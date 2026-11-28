/**
 * Unified Media Remote (custom:unified-media-remote)
 *
 * 5-room smart TV & streaming controller supporting Vizio SmartCast + Roku ECP-2
 * rooms (Master Bedroom, Family Room, Playroom, Guest Bedroom) and an LG webOS TV
 * room (Basement) with Wake-on-LAN auto-wake.
 *
 * Key capabilities:
 * - Adaptive responsive layouts (portrait, phone-landscape, 2-col wide, 3-col ultrawide)
 * - Optimistic power, input, mute, and volume state reconciliation (incl. closed-loop
 *   Vizio SmartCast / HDMI-ARC soundbar volume control and serialized +/- steps)
 * - Swipeable dual-mode D-Pad (Roku vs. Vizio TV) and dedicated LG webOS D-Pad mode
 * - Real-time Roku ECP-2 installed app discovery and quick-launch grids
 * - Live device keyboard typing dock (invisible sentinel diffing for mobile Backspace)
 * - Roku Private Listening (Headphones Mode) via backend WebSocket 48kHz stereo PCM
 * - Bidirectional room sync with Home Assistant `input_select.active_roku` (Apple Watch)
 */
class UnifiedMediaRemote extends (window.HubCardBase || HTMLElement) {
  // === Constructor & Device / App Catalogs ===

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._hass = null;
    this._config = {};
    this._activeRoom = null;
    this._initialized = false;
    this._mediaRemoteVersion = 50;
    this._maxVolumePct = 70;
    this._lastSignature = '';
    this._optimistic = {};
    this._manualNavMode = {};
    this._lastKnownSource = {};
    this._lastKnownVolume = {};
    this._liveVizioAudio = {};
    this._liveVizioAudioTs = {};
    this._fetchingLiveVizioAudio = {};
    this._refreshTimers = {};
    this._volDragging = false;
    this._volDragRoom = null;
    this._volDragValue = null;
    this._volDragReleaseTimer = null;
    this._volCommitTimers = {};
    this._volExpireTimers = {};
    this._volReqSeq = {};
    this._volStepQueues = {};
    this._volStepPending = {};
    this._resizeObserver = null;
    this._boundUpdateLayout = () => this._updateLayoutMode();

    // Native Device Keyboard state (Live typing for Roku ECP-2 & Vizio SmartCast)
    this._kbOpen = false;
    this._kbTargetOverride = null;
    this._kbSentinel = '\u200B';
    this._kbPrevVal = '\u200B';
    this._kbQueue = Promise.resolve();
    this._kbStatusTimer = null;

    // Roku Private Listening (Headphones Mode) state
    this._headphonesState = 'off'; // 'off' | 'connecting' | 'streaming'
    this._headphonesRoom = null;
    this._headphonesWs = null;
    this._audioCtx = null;
    this._nextPlayTime = 0;

    // Real-time ECP-2 Roku installed apps cache per room (bypasses HA's 15-min cache)
    this._liveRokuApps = {};
    this._fetchingRokuApps = {};
    this._appsPollTimer = null;
    this._lastExternalWatchRoom = null;
    this._roomSelectLockUntil = 0;
    this._boundVisibilityRefresh = () => {
      if (!document.hidden && this._activeRoom) {
        void this._fetchLiveRokuApps(this._activeRoom, true);
      }
    };

    this._rooms = this._buildDefaultRooms();
    this._webosAppCatalog = this._buildWebosAppCatalog();
    this._channelCatalog = this._buildChannelCatalog();

    this._vizioSmartInputs = [
      { label: 'SmartCast Home', cmd: 'smartcast', color: '#38BDF8', bg: 'rgba(56, 189, 248, 0.16)', border: 'rgba(56, 189, 248, 0.42)' },
      { label: 'WatchFree+', source: 'WatchFree+', color: '#F472B6', bg: 'rgba(244, 114, 182, 0.16)', border: 'rgba(244, 114, 182, 0.4)' },
      { label: 'AirPlay', source: 'AirPlay', color: '#E2E8F0', bg: 'rgba(255, 255, 255, 0.10)', border: 'rgba(255, 255, 255, 0.28)' },
      { label: 'YouTube TV', source: 'YouTube TV', color: '#FF2626', bg: 'rgba(255, 38, 38, 0.15)', border: 'rgba(255, 38, 38, 0.4)' }
    ];
  }

  // Defines the 5 room configs (HA entities, HDMI defaults, and HubProfile-injected LAN targets/WoL MACs).
  _buildDefaultRooms() {
    return {
      master_bedroom: {
        id: 'master_bedroom',
        name: 'Master Bedroom',
        shortName: 'Master',
        icon: 'mdi:bed-king-outline',
        tvEntity: 'media_player.master_bedroom_vizio',
        tvRemote: 'remote.master_bedroom_vizio',
        inputSensor: 'sensor.master_bedroom_vizio_inputs',
        rokuEntity: 'media_player.master_bedroom_master_bedroom_roku',
        rokuRemote: 'remote.master_bedroom_master_bedroom_roku',
        headphonesSensor: 'binary_sensor.master_bedroom_master_bedroom_roku_headphones_connected',
        rokuIp: (window.HubProfile && window.HubProfile.get().remote_rooms && window.HubProfile.get().remote_rooms.master_bedroom && window.HubProfile.get().remote_rooms.master_bedroom.roku_ip) || '',
        rokuPort: 'HDMI-3',
        defaultHdmiNames: {
          'HDMI-1': 'VIZIO AIO',
          'HDMI-2': 'Steam Deck',
          'HDMI-3': 'Roku'
        }
      },
      family_room: {
        id: 'family_room',
        name: 'Family Room',
        shortName: 'Family',
        icon: 'mdi:sofa',
        tvEntity: 'media_player.family_room_tv',
        tvRemote: 'remote.family_room_family_room_tv',
        soundbarEntity: 'media_player.family_room_stream_soundbar',
        inputSensor: 'sensor.family_room_vizio_inputs',
        rokuEntity: 'media_player.family_room_roku',
        rokuRemote: 'remote.family_room_roku',
        headphonesSensor: 'binary_sensor.family_room_roku_headphones_connected',
        rokuIp: (window.HubProfile && window.HubProfile.get().remote_rooms && window.HubProfile.get().remote_rooms.family_room && window.HubProfile.get().remote_rooms.family_room.roku_ip) || '',
        rokuPort: 'HDMI-1',
        defaultHdmiNames: {
          'HDMI-1': 'Stream Soundbar',
          'HDMI-2': 'Steam Deck',
          'HDMI-3': 'HDMI-3'
        }
      },
      playroom: {
        id: 'playroom',
        name: 'Playroom',
        shortName: 'Playroom',
        icon: 'mdi:gamepad-variant-outline',
        tvEntity: 'media_player.playroom_tv',
        tvRemote: 'remote.playroom_playroom_tv',
        inputSensor: 'sensor.playroom_vizio_inputs',
        rokuEntity: 'media_player.playroom_roku',
        rokuRemote: 'remote.playroom_roku',
        headphonesSensor: 'binary_sensor.playroom_roku_headphones_connected',
        rokuIp: (window.HubProfile && window.HubProfile.get().remote_rooms && window.HubProfile.get().remote_rooms.playroom && window.HubProfile.get().remote_rooms.playroom.roku_ip) || '',
        rokuPort: 'HDMI-1',
        defaultHdmiNames: {
          'HDMI-1': 'Playroom Roku',
          'HDMI-2': 'Steam Deck',
          'HDMI-3': 'HDMI-3'
        }
      },
      guest_room: {
        id: 'guest_room',
        name: 'Guest Bedroom',
        shortName: 'Guest',
        icon: 'mdi:bed-queen-outline',
        tvEntity: 'media_player.master_bedroom_tv',
        tvRemote: 'remote.master_bedroom_guest_bedroom_tv',
        inputSensor: 'sensor.guest_bedroom_vizio_inputs',
        rokuEntity: 'media_player.master_bedroom_roku',
        rokuRemote: 'remote.master_bedroom',
        headphonesSensor: 'binary_sensor.master_bedroom_headphones_connected',
        rokuIp: (window.HubProfile && window.HubProfile.get().remote_rooms && window.HubProfile.get().remote_rooms.guest_room && window.HubProfile.get().remote_rooms.guest_room.roku_ip) || '',
        rokuPort: 'HDMI-3',
        defaultVisiblePorts: ['HDMI-3'],
        defaultHdmiNames: {
          'HDMI-3': 'Guest Bedroom'
        }
      },
      basement: {
        id: 'basement',
        name: 'Basement',
        shortName: 'Basement',
        icon: 'mdi:television-classic',
        platform: 'webos',
        tvEntity: 'media_player.lg_webos_tv_43un6955zuf',
        tvIp: (window.HubProfile && window.HubProfile.get().remote_rooms && window.HubProfile.get().remote_rooms.basement && window.HubProfile.get().remote_rooms.basement.tv_ip) || '',
        wolMacs: ((window.HubProfile && window.HubProfile.get().remote_rooms && window.HubProfile.get().remote_rooms.basement && window.HubProfile.get().remote_rooms.basement.wol_macs) || '').split(',').map((s) => s.trim()).filter(Boolean),
        defaultInput: 'HDMI 1',
        defaultHdmiNames: {
          'HDMI 1': 'HDMI 1'
        }
      }
    };
  }

  // Curated Roku streaming channels mapped to locally hosted channel artwork.
  _buildChannelCatalog() {
    return [
      { label: 'Netflix', source: 'Netflix', icon: '/local/hub/assets/roku_icons/12.png', border: 'rgba(229, 9, 20, 0.45)' },
      { label: 'YouTube', source: 'YouTube', icon: '/local/hub/assets/roku_icons/837.png', border: 'rgba(255, 38, 38, 0.45)' },
      { label: 'Disney+', source: 'Disney Plus', icon: '/local/hub/assets/roku_icons/291097.png', border: 'rgba(56, 189, 248, 0.45)' },
      { label: 'Hulu', source: 'Hulu', icon: '/local/hub/assets/roku_icons/2285.png', border: 'rgba(28, 231, 131, 0.45)' },
      { label: 'HBO Max', source: 'HBO Max', icon: '/local/hub/assets/roku_icons/61322.png', border: 'rgba(167, 139, 250, 0.45)' },
      { label: 'Prime Video', source: 'Prime Video', icon: '/local/hub/assets/roku_icons/13.png', border: 'rgba(56, 189, 248, 0.45)' },
      { label: 'Apple TV', source: 'Apple TV', icon: '/local/hub/assets/roku_icons/551012.png', border: 'rgba(255, 255, 255, 0.32)' },
      { label: 'Plex', source: 'Plex - Free Movies & TV', icon: '/local/hub/assets/roku_icons/13535.png', border: 'rgba(251, 191, 36, 0.45)' },
      { label: 'PBS Kids', source: 'PBS KIDS', icon: '/local/hub/assets/roku_icons/23333.png', border: 'rgba(163, 230, 53, 0.45)' },
      { label: 'Peacock', source: 'Peacock TV', icon: '/local/hub/assets/roku_icons/593099.png', border: 'rgba(250, 204, 21, 0.45)' },
      { label: 'Paramount+', source: 'Paramount Plus', icon: '/local/hub/assets/roku_icons/31440.png', border: 'rgba(96, 165, 250, 0.45)' },
      { label: 'Spotify', source: 'Spotify Music', icon: '/local/hub/assets/roku_icons/22297.png', border: 'rgba(34, 197, 94, 0.45)' },
      { label: 'NBC', source: 'NBC', icon: '/local/hub/assets/roku_icons/68669.png', border: 'rgba(148, 163, 184, 0.35)' },
      { label: 'Discovery+', source: 'discovery+', icon: '/local/hub/assets/roku_icons/593290.png', border: 'rgba(56, 189, 248, 0.35)' },
      { label: 'Tubi', source: 'Tubi - Free Movies & TV', icon: '/local/hub/assets/roku_icons/41468.png', border: 'rgba(249, 115, 22, 0.4)' },
      { label: 'Fox News', source: 'Fox News: US & World Headlines', icon: '/local/hub/assets/roku_icons/2946.png', border: 'rgba(59, 130, 246, 0.4)' },
      { label: 'Roku Channel', source: 'The Roku Channel', icon: '/local/hub/assets/roku_icons/151908.png', border: 'rgba(168, 85, 247, 0.4)' },
      { label: 'Kids & Family', source: 'Kids & Family on The Roku Channel', icon: '/local/hub/assets/roku_icons/606242.png', border: 'rgba(168, 85, 247, 0.35)' }
    ];
  }

  // Curated LG webOS streaming apps with source-list aliases and webOS launcher IDs.
  _buildWebosAppCatalog() {
    return [
      { label: 'Netflix', aliases: ['Netflix'], appId: 'netflix', icon: '/local/hub/assets/roku_icons/12.png', border: 'rgba(229, 9, 20, 0.5)' },
      { label: 'YouTube', aliases: ['YouTube'], appId: 'youtube.leanback.v4', icon: '/local/hub/assets/roku_icons/837.png', border: 'rgba(255, 38, 38, 0.45)' },
      { label: 'Disney+', aliases: ['Disney+', 'Disney Plus'], appId: 'com.disney.disneyplus-prod', icon: '/local/hub/assets/roku_icons/291097.png', border: 'rgba(56, 189, 248, 0.45)' },
      { label: 'Prime Video', aliases: ['Amazon Prime Video', 'Prime Video'], appId: 'amazon', icon: '/local/hub/assets/roku_icons/13.png', border: 'rgba(56, 189, 248, 0.45)' },
      { label: 'Hulu', aliases: ['Hulu'], appId: 'hulu', icon: '/local/hub/assets/roku_icons/2285.png', border: 'rgba(28, 231, 131, 0.45)' },
      { label: 'Max', aliases: ['Max', 'HBO Max'], appId: 'com.hbo.hbomax', icon: '/local/hub/assets/roku_icons/61322.png', border: 'rgba(167, 139, 250, 0.45)' },
      { label: 'Apple TV', aliases: ['Apple TV', 'Apple TV+'], appId: 'com.apple.appletv', icon: '/local/hub/assets/roku_icons/551012.png', border: 'rgba(255, 255, 255, 0.32)' },
      { label: 'Plex', aliases: ['Plex'], appId: 'cdp-30', icon: '/local/hub/assets/roku_icons/13535.png', border: 'rgba(251, 191, 36, 0.45)' },
      { label: 'Peacock', aliases: ['Peacock', 'Peacock TV'], appId: 'com.peacocktv.peacock', icon: '/local/hub/assets/roku_icons/593099.png', border: 'rgba(250, 204, 21, 0.45)' },
      { label: 'Paramount+', aliases: ['Paramount+', 'Paramount Plus'], appId: 'com.cbs.ott', icon: '/local/hub/assets/roku_icons/31440.png', border: 'rgba(96, 165, 250, 0.45)' },
      { label: 'Spotify', aliases: ['Spotify', 'Spotify Music'], appId: 'spotify-beehive', icon: '/local/hub/assets/roku_icons/22297.png', border: 'rgba(34, 197, 94, 0.45)' },
      { label: 'Tubi', aliases: ['Tubi', 'Tubi TV'], appId: 'com.tubitv.ott', icon: '/local/hub/assets/roku_icons/41468.png', border: 'rgba(249, 115, 22, 0.4)' }
    ];
  }

  // === Lifecycle, Responsive Layout & Live Polling ===

  // Installs gesture/layout listeners and polls live Roku apps every 12s while the tab is visible.
  connectedCallback() {
    this._installPullToRefreshBlocker();
    this._bindResponsiveLayout(() => this._updateLayoutMode());
    document.addEventListener('visibilitychange', this._boundVisibilityRefresh);
    window.addEventListener('focus', this._boundVisibilityRefresh);
    if (this._activeRoom) {
      void this._fetchLiveRokuApps(this._activeRoom, true);
    }
    if (!this._appsPollTimer) {
      this._appsPollTimer = setInterval(() => {
        if (!document.hidden && this._activeRoom) {
          void this._fetchLiveRokuApps(this._activeRoom, true);
        }
      }, 12000);
    }
  }

  disconnectedCallback() {
    this._unbindResponsiveLayout();
    document.removeEventListener('visibilitychange', this._boundVisibilityRefresh);
    window.removeEventListener('focus', this._boundVisibilityRefresh);
    if (this._appsPollTimer) {
      clearInterval(this._appsPollTimer);
      this._appsPollTimer = null;
    }
    this._clearVolumeTimers();
    this._stopHeadphones();
  }

  _apiWsUrl(params = {}) {
    return window.HubApi && typeof window.HubApi.wsUrl === 'function' ? window.HubApi.wsUrl(params) : '/api/home_hub/ws';
  }

  // Queries backend ECP-2 proxy for installed Roku apps, bypassing HA's 15-minute source_list cache.
  async _fetchLiveRokuApps(roomKey, force = false) {
    const r = this._rooms[roomKey];
    if (!r || !r.rokuIp) return;
    if (this._fetchingRokuApps[roomKey] && !force) return;
    this._fetchingRokuApps[roomKey] = true;
    try {
      const data = await this._apiGet('apps', { ip: r.rokuIp });
      if (data && Array.isArray(data.apps) && data.apps.length > 0) {
        const prevJson = JSON.stringify(this._liveRokuApps[roomKey] || []);
        const nextJson = JSON.stringify(data.apps);
        this._liveRokuApps[roomKey] = data.apps;
        if (prevJson !== nextJson && this._initialized) {
          this._lastSignature = '';
          this._updateUI();
        }
      }
    } catch (e) {
      // Fallback to HA source_list if unreachable
    } finally {
      this._fetchingRokuApps[roomKey] = false;
    }
  }

  // Switches shell CSS grid classes across portrait, phone-landscape, wide, and ultrawide viewports.
  _updateLayoutMode() {
    if (!this.shadowRoot) return;
    const shell = this.shadowRoot.getElementById('remoteShell');
    if (!shell) return;

    const hostWidth = this.getBoundingClientRect().width || window.innerWidth;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const isLandscapeViewport = vw > vh;

    shell.classList.remove('mode-portrait', 'mode-phone-landscape', 'mode-wide', 'mode-ultrawide');

    if (isLandscapeViewport && vh <= 540 && hostWidth >= 460) {
      shell.classList.add('mode-phone-landscape');
    } else if (hostWidth >= 980 && vh > 540) {
      shell.classList.add('mode-ultrawide');
    } else if (hostWidth >= 600) {
      shell.classList.add('mode-wide');
    } else {
      shell.classList.add('mode-portrait');
    }
  }

  setConfig(config) {
    this._config = config || {};
    if (this._config.default_room && this._rooms[this._config.default_room]) {
      this._activeRoom = this._config.default_room;
    }
  }

  // Reconciles HA state against optimistic locks, external Watch room changes, and volume caches;
  // skips DOM updates unless the computed state signature changed.
  set hass(hass) {
    this._hass = hass;
    const activeSel = hass.states['input_select.active_roku'];
    if (activeSel && this._rooms[activeSel.state]) {
      // Follow external room switches (e.g., Apple Watch) unless a local room tap lock is active
      if (
        this._lastExternalWatchRoom &&
        this._lastExternalWatchRoom !== activeSel.state &&
        Date.now() > (this._roomSelectLockUntil || 0)
      ) {
        this._activeRoom = activeSel.state;
      }
      this._lastExternalWatchRoom = activeSel.state;
    }
    if (!this._activeRoom) {
      // On first load, prefer whichever TV is currently powered on before falling back to active_roku
      for (const key of Object.keys(this._rooms)) {
        const tv = hass.states[this._rooms[key].tvEntity];
        if (tv && tv.state === 'on') {
          this._activeRoom = key;
          break;
        }
      }
      if (!this._activeRoom) {
        if (activeSel && this._rooms[activeSel.state]) {
          this._activeRoom = activeSel.state;
        } else {
          this._activeRoom = 'master_bedroom';
        }
      }
    }

    // Expire or settle optimistic power/source/mute/volume overrides once HA catches up
    // (holds volume locks while serialized step queues or SmartCast ramps are in flight).
    const now = Date.now();
    for (const roomKey of Object.keys(this._optimistic)) {
      const opt = this._optimistic[roomKey];
      if (!opt) continue;
      const tvObj = hass.states[this._rooms[roomKey].tvEntity];
      if (opt.power && (now > opt.power.expires || (tvObj && tvObj.state === opt.power.state))) {
        delete opt.power;
      }
      if (opt.source && (now > opt.source.expires || (tvObj && tvObj.attributes && tvObj.attributes.source === opt.source.value))) {
        delete opt.source;
      }
      if (opt.muted && (now > opt.muted.expires || (tvObj && tvObj.attributes && Boolean(tvObj.attributes.is_volume_muted) === opt.muted.value))) {
        delete opt.muted;
      }
      if (opt.volume) {
        const realVol = this._getRealTvVolume(roomKey, hass);
        const stepPending = (this._volStepPending && this._volStepPending[roomKey]) || 0;
        const commitPending = Boolean(this._volCommitTimers && this._volCommitTimers[roomKey]);
        if (now > opt.volume.expires) {
          delete opt.volume;
        } else if (realVol !== null && !stepPending && !commitPending && !opt.volume.inFlight) {
          if (opt.volume.mode === 'set') {
            const matchedExact = realVol === opt.volume.value;
            const movedAndNear = opt.volume.base !== null && realVol !== opt.volume.base && Math.abs(realVol - opt.volume.value) <= 1;
            if (matchedExact || movedAndNear) {
              delete opt.volume;
            }
          } else if (opt.volume.mode === 'step') {
            const settledEnough = (now - (opt.volume.lastActionAt || 0)) >= 900;
            if (settledEnough) {
              const movedFromBase = opt.volume.base === null || realVol !== opt.volume.base;
              const reachedTarget =
                (opt.volume.dir > 0 && movedFromBase && realVol >= opt.volume.value) ||
                (opt.volume.dir < 0 && movedFromBase && realVol <= opt.volume.value) ||
                (opt.volume.dir === 0 && realVol === opt.volume.value);
              if (reachedTarget) {
                delete opt.volume;
              }
            }
          }
        }
      }
    }

    this._lastKnownVolume = this._lastKnownVolume || {};
    for (const roomKey of Object.keys(this._rooms)) {
      const tvObj = hass.states[this._rooms[roomKey].tvEntity];
      const tvActive = Boolean(tvObj && this._isTvActiveState(tvObj.state));
      if (!tvActive) {
        delete this._lastKnownVolume[roomKey];
      } else {
        const rv = this._getRealTvVolume(roomKey, hass);
        const curOpt = this._optimistic[roomKey] && this._optimistic[roomKey].volume;
        const rampBusy = Boolean(curOpt && curOpt.inFlight && now <= curOpt.expires);
        if (rv !== null && !rampBusy) {
          this._lastKnownVolume[roomKey] = rv;
        }
      }
    }

    // Clear any manual Roku/Vizio D-pad override whenever the TV's physical input changes
    for (const roomKey of Object.keys(this._rooms)) {
      const curSrc = this._getEffectiveTvSource(roomKey);
      if (this._lastKnownSource[roomKey] && this._lastKnownSource[roomKey] !== curSrc) {
        delete this._manualNavMode[roomKey];
      }
      this._lastKnownSource[roomKey] = curSrc;
    }

    const sig = this._computeStateSignature(hass);
    if (!this._initialized) {
      this._renderSkeleton();
      this._initialized = true;
      this._updateLayoutMode();
      void this._fetchLiveRokuApps(this._activeRoom, true);
      void this._fetchLiveVizioAudio(null, true);
    } else if (!this._liveRokuApps[this._activeRoom]) {
      void this._fetchLiveRokuApps(this._activeRoom, false);
    }
    if (sig !== this._lastSignature) {
      this._lastSignature = sig;
      this._updateUI();
    }
  }

  // === Roku Private Listening (WebSocket 48kHz Stereo PCM Audio) ===

  _toggleHeadphones() {
    if (this._headphonesState !== 'off' && this._headphonesRoom === this._activeRoom) {
      this._stopHeadphones();
      return;
    }
    this._startHeadphones(this._activeRoom);
  }

  // Unlocks WebAudio inside the tap gesture and opens the backend binary PCM WebSocket bridge.
  _startHeadphones(roomKey) {
    this._stopHeadphones();
    const room = this._rooms[roomKey];
    if (!room || !room.rokuIp) return;

    // Unlock WebAudio synchronously inside user gesture (critical for iOS Safari / Companion App)
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!this._audioCtx || this._audioCtx.state === 'closed') {
        this._audioCtx = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' });
      }
      if (this._audioCtx.state === 'suspended') {
        this._audioCtx.resume();
      }
      const silent = this._audioCtx.createBuffer(1, 1, 48000);
      const src = this._audioCtx.createBufferSource();
      src.buffer = silent;
      src.connect(this._audioCtx.destination);
      src.start(0);
    } catch (e) {
      console.warn('AudioContext init error:', e);
    }

    this._headphonesRoom = roomKey;
    this._headphonesState = 'connecting';
    this._nextPlayTime = 0;
    this._lastSignature = '';
    this._updateUI();

    const wsUrl = this._apiWsUrl({ ip: room.rokuIp });
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    this._headphonesWs = ws;

    ws.onmessage = (event) => {
      if (ws !== this._headphonesWs) return;
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'state' && msg.state === 'streaming') {
            this._headphonesState = 'streaming';
            this._lastSignature = '';
            this._updateUI();
            if (room.headphonesSensor) {
              this._scheduleEntityRefresh(room.headphonesSensor);
            }
          } else if (msg.type === 'error') {
            console.error('Roku Private Listening error:', msg.message);
            this._stopHeadphones();
          }
        } catch (err) {}
      } else if (event.data instanceof ArrayBuffer) {
        this._playPcmChunk(event.data);
      }
    };

    ws.onerror = () => {
      if (ws === this._headphonesWs) {
        this._stopHeadphones();
      }
    };

    ws.onclose = () => {
      if (ws === this._headphonesWs) {
        this._headphonesWs = null;
        this._headphonesState = 'off';
        this._headphonesRoom = null;
        this._lastSignature = '';
        this._updateUI();
        if (room.headphonesSensor) {
          this._scheduleEntityRefresh(room.headphonesSensor);
        }
      }
    };
  }

  // Signals the backend to tear down the Roku RTP session and resets local audio scheduling state.
  _stopHeadphones() {
    const prevRoom = this._headphonesRoom && this._rooms[this._headphonesRoom];
    if (this._headphonesWs) {
      const ws = this._headphonesWs;
      this._headphonesWs = null;
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send('stop');
        }
        ws.close();
      } catch (e) {}
    }
    this._headphonesState = 'off';
    this._headphonesRoom = null;
    this._nextPlayTime = 0;
    this._lastSignature = '';
    if (this._initialized) {
      this._updateUI();
    }
    if (prevRoom && prevRoom.headphonesSensor) {
      this._scheduleEntityRefresh(prevRoom.headphonesSensor);
    }
  }

  // De-interleaves incoming 48kHz stereo Int16 PCM into WebAudio buffers with jitter lookahead and drift clamping.
  _playPcmChunk(arrayBuffer) {
    if (!this._audioCtx || arrayBuffer.byteLength < 4) return;
    if (this._audioCtx.state === 'suspended') {
      this._audioCtx.resume();
    }

    const int16 = new Int16Array(arrayBuffer);
    const numSamples = int16.length >> 1; // Stereo interleaved (L, R)
    if (numSamples <= 0) return;

    const audioBuffer = this._audioCtx.createBuffer(2, numSamples, 48000);
    const left = audioBuffer.getChannelData(0);
    const right = audioBuffer.getChannelData(1);

    for (let i = 0, j = 0; i < numSamples; i++, j += 2) {
      left[i] = int16[j] / 32768.0;
      right[i] = int16[j + 1] / 32768.0;
    }

    const now = this._audioCtx.currentTime;
    if (this._nextPlayTime < now + 0.015) {
      // Initial buffer or underrun recovery: 120ms lookahead
      this._nextPlayTime = now + 0.12;
    } else if (this._nextPlayTime > now + 0.45) {
      // Prevent latency drift
      this._nextPlayTime = now + 0.15;
    }

    const source = this._audioCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this._audioCtx.destination);
    source.start(this._nextPlayTime);
    this._nextPlayTime += audioBuffer.duration;
  }

  // === Effective State Resolution, Volume Sync & Entity Refresh ===

  _isTvActiveState(stateVal) {
    const s = String(stateVal || '').trim().toLowerCase();
    return Boolean(s && s !== 'off' && s !== 'standby' && s !== 'unavailable' && s !== 'unknown');
  }

  _getEffectiveTvState(roomKey) {
    const r = this._rooms[roomKey];
    const tv = this._hass && this._hass.states[r.tvEntity];
    const realActive = Boolean(tv && this._isTvActiveState(tv.state));
    const opt = this._optimistic[roomKey] && this._optimistic[roomKey].power;
    if (opt) {
      if ((opt.state === 'on' && realActive) || (opt.state === 'off' && !realActive)) {
        delete this._optimistic[roomKey].power;
      } else if (Date.now() <= opt.expires) {
        return opt.state;
      }
    }
    return realActive ? 'on' : 'off';
  }

  _getEffectiveTvSource(roomKey) {
    const r = this._rooms[roomKey];
    const tv = this._hass && this._hass.states[r.tvEntity];
    const opt = this._optimistic[roomKey] && this._optimistic[roomKey].source;
    if (opt && Date.now() <= opt.expires) {
      return opt.value;
    }
    return (tv && tv.attributes && tv.attributes.source) || r.rokuPort || r.defaultInput || '';
  }

  // Prefers an active HDMI-ARC soundbar entity when present; otherwise falls back to the TV entity.
  _getAudioEntity(roomKey, hass = this._hass) {
    const r = this._rooms && this._rooms[roomKey];
    if (!r) return null;
    if (r.soundbarEntity && hass && hass.states) {
      const sb = hass.states[r.soundbarEntity];
      if (sb && this._isTvActiveState(sb.state) && sb.attributes && typeof sb.attributes.volume_level === 'number') {
        return r.soundbarEntity;
      }
    }
    return r.tvEntity;
  }

  _getEffectiveTvMuted(roomKey) {
    const r = this._rooms[roomKey];
    const audioEid = this._getAudioEntity(roomKey) || r.tvEntity;
    const tv = this._hass && this._hass.states[audioEid];
    const opt = this._optimistic[roomKey] && this._optimistic[roomKey].muted;
    if (opt && Date.now() <= opt.expires) {
      return opt.value;
    }
    if (tv && tv.attributes && typeof tv.attributes.is_volume_muted === 'boolean') {
      return tv.attributes.is_volume_muted;
    }
    const live = this._liveVizioAudio && this._liveVizioAudio[roomKey];
    if (live && typeof live.muted === 'boolean') {
      return live.muted;
    }
    return false;
  }

  _getRealTvVolume(roomKey, hass = this._hass) {
    const audioEid = this._getAudioEntity(roomKey, hass);
    const tv = hass && audioEid ? hass.states[audioEid] : null;
    if (tv && tv.attributes && typeof tv.attributes.volume_level === 'number') {
      return Math.max(0, Math.min(100, Math.round(tv.attributes.volume_level * 100)));
    }
    return null;
  }

  // Resolves display volume: optimistic lock -> live HA attribute -> direct SmartCast poll -> last known volume.
  _getEffectiveTvVolume(roomKey) {
    const opt = this._optimistic && this._optimistic[roomKey] && this._optimistic[roomKey].volume;
    if (opt && Date.now() <= opt.expires) {
      return opt.value;
    }
    const realVol = this._getRealTvVolume(roomKey);
    if (realVol !== null) {
      return realVol;
    }
    const live = this._liveVizioAudio && this._liveVizioAudio[roomKey];
    if (live && typeof live.volume === 'number') {
      return live.volume;
    }
    if (this._lastKnownVolume && typeof this._lastKnownVolume[roomKey] === 'number') {
      return this._lastKnownVolume[roomKey];
    }
    return 0;
  }

  // Polls backend SmartCast audio state directly to bypass HA's 15-30s Vizio polling delay.
  async _fetchLiveVizioAudio(roomKey = null, force = false) {
    if (!this._rooms) return;
    if (roomKey && this._rooms[roomKey] && this._rooms[roomKey].platform === 'webos') return;
    const key = roomKey || '__all__';
    this._liveVizioAudio = this._liveVizioAudio || {};
    this._liveVizioAudioTs = this._liveVizioAudioTs || {};
    this._fetchingLiveVizioAudio = this._fetchingLiveVizioAudio || {};
    const now = Date.now();
    if (!force && (this._fetchingLiveVizioAudio[key] || (now - (this._liveVizioAudioTs[key] || 0)) < 8000)) {
      return;
    }
    this._fetchingLiveVizioAudio[key] = true;
    try {
      const params = { cmd: 'live_volume' };
      if (roomKey) params.room = roomKey;
      const data = await this._apiGet('watch_remote', params);
      if (data && data.ok && data.rooms && typeof data.rooms === 'object') {
        const ts = Date.now();
        this._liveVizioAudioTs[key] = ts;
        let changed = false;
        for (const [rk, info] of Object.entries(data.rooms)) {
          if (!info || typeof info.volume !== 'number') continue;
          const curOpt = this._optimistic && this._optimistic[rk] && this._optimistic[rk].volume;
          if (curOpt && curOpt.inFlight && ts <= curOpt.expires) continue;
          const prev = this._liveVizioAudio[rk];
          const nextVol = Math.max(0, Math.min(100, Math.round(info.volume)));
          const nextMuted = typeof info.muted === 'boolean' ? info.muted : null;
          if (!prev || prev.volume !== nextVol || prev.muted !== nextMuted) {
            changed = true;
          }
          this._liveVizioAudio[rk] = { volume: nextVol, muted: nextMuted, ts };
          this._liveVizioAudioTs[rk] = ts;
        }
        if (changed && this._initialized) {
          this._syncVolumeUI();
          if (this._hass) {
            this._lastSignature = this._computeStateSignature(this._hass);
          }
        }
      }
    } catch (_err) {
      // Non-fatal: HA entity polling remains fallback
    } finally {
      this._fetchingLiveVizioAudio[key] = false;
    }
  }

  // Updates volume slider, percentage labels, mute state, and cap indicator in-place without rebuilding the DOM.
  _syncVolumeUI() {
    if (!this.shadowRoot || !this._initialized || !this._activeRoom) return;
    const roomKey = this._activeRoom;
    const maxVol = this._maxVolumePct || 70;
    const isMuted = this._getEffectiveTvMuted(roomKey);
    const volSlider = this.shadowRoot.getElementById('volSlider');
    const volPctLabel = this.shadowRoot.getElementById('volPctLabel');
    const volHeaderState = this.shadowRoot.getElementById('volHeaderState');
    const muteBtn = this.shadowRoot.getElementById('volMuteBtn');
    const muteBtnLabel = this.shadowRoot.getElementById('muteBtnLabel');
    const volUpBtn = this.shadowRoot.getElementById('volUpBtn');

    const volLevel = this._getEffectiveTvVolume(roomKey);
    if (!(this._volDragging && this._volDragRoom === roomKey)) {
      if (volSlider) volSlider.value = Math.min(maxVol, volLevel);
      if (volPctLabel) volPctLabel.textContent = `${volLevel}%`;
      if (volHeaderState) volHeaderState.textContent = isMuted ? 'Muted' : `${volLevel}%`;
    }
    if (volUpBtn) {
      const atCap = volLevel >= maxVol;
      volUpBtn.disabled = atCap;
      volUpBtn.style.opacity = atCap ? '0.42' : '';
      volUpBtn.title = atCap ? `Volume capped at ${maxVol}%` : 'Volume Up';
    }
    if (muteBtn) muteBtn.className = `vol-btn ${isMuted ? 'muted' : ''}`;
    if (muteBtnLabel) muteBtnLabel.textContent = isMuted ? 'UNMUTE' : 'MUTE';
  }

  // Returns true when a Vizio room is currently on its Roku HDMI port (matching raw port ID or custom label).
  _isOnRokuInput(roomKey) {
    const r = this._rooms[roomKey];
    if (!r || r.platform === 'webos') return false;
    const isTvOn = this._getEffectiveTvState(roomKey) === 'on';
    if (!isTvOn) return true;
    const src = this._getEffectiveTvSource(roomKey);
    const hdmiMap = this._getHdmiDisplayNames(roomKey);
    const rokuCustomName = hdmiMap[r.rokuPort];
    const mappedLabel = (hdmiMap[src] || '').toLowerCase();
    return (
      src === r.rokuPort ||
      Boolean(rokuCustomName && src === rokuCustomName) ||
      mappedLabel.includes('roku') ||
      String(src || '').toLowerCase().includes('roku')
    );
  }

  _isWebosRoom(roomKey) {
    const r = this._rooms[roomKey];
    return Boolean(r && r.platform === 'webos');
  }

  // Resolves which D-Pad mode is active: webOS for LG rooms, manual user override, or auto-selected from HDMI input.
  _getEffectiveNavMode(roomKey) {
    if (this._isWebosRoom(roomKey)) {
      return 'webos';
    }
    if (this._manualNavMode[roomKey]) {
      return this._manualNavMode[roomKey];
    }
    return this._isOnRokuInput(roomKey) ? 'roku' : 'vizio';
  }

  _setNavMode(mode) {
    if (this._isWebosRoom(this._activeRoom)) return;
    if (mode !== 'roku' && mode !== 'vizio') return;
    this._manualNavMode[this._activeRoom] = mode;
    this._lastSignature = '';
    this._updateUI();
  }

  // Parses Vizio input sensor ITEMS (supporting both current_inputs and legacy firmware schemas) for HDMI names.
  _getHdmiDisplayNames(roomKey) {
    const r = this._rooms[roomKey];
    const names = Object.assign({}, r.defaultHdmiNames);
    if (this._hass && r.inputSensor && this._hass.states[r.inputSensor]) {
      const sensorObj = this._hass.states[r.inputSensor];
      const items = sensorObj.attributes && sensorObj.attributes.ITEMS;
      if (Array.isArray(items)) {
        const curInputsItem = items.find((i) => i && i.CNAME === 'current_inputs' && Array.isArray(i.VALUE));
        if (curInputsItem) {
          for (const ci of curInputsItem.VALUE) {
            const port = ci && ci.NAME;
            const rawCustom = ci && typeof ci.CUSTOM_NAME === 'string' ? ci.CUSTOM_NAME.trim() : '';
            if (port && port.startsWith('HDMI-') && rawCustom) {
              if (roomKey === 'playroom' && port === 'HDMI-1' && rawCustom === 'VIZIO M21d') {
                names[port] = 'Playroom Roku';
              } else if (rawCustom !== port || !r.defaultHdmiNames[port]) {
                names[port] = rawCustom === 'Stream Soundba' ? 'Stream Soundbar' : rawCustom;
              }
            }
          }
        } else {
          for (const item of items) {
            const port = item.NAME;
            const customName = item.VALUE && typeof item.VALUE.NAME === 'string' ? item.VALUE.NAME.trim() : '';
            if (port && port.startsWith('HDMI-') && customName) {
              if (roomKey === 'guest_room' && port === 'HDMI-3' && customName === 'Guest Roku') {
                names[port] = 'Guest Bedroom';
              } else if (customName !== port || !r.defaultHdmiNames[port]) {
                names[port] = customName === 'Stream Soundba' ? 'Stream Soundbar' : customName;
              }
            }
          }
        }
      }
    }
    return names;
  }

  _getVisibleHdmiPorts(roomKey) {
    const r = this._rooms[roomKey];
    if (this._hass && r.inputSensor && this._hass.states[r.inputSensor]) {
      const sensorObj = this._hass.states[r.inputSensor];
      const items = sensorObj.attributes && sensorObj.attributes.ITEMS;
      if (Array.isArray(items)) {
        const curInputsItem = items.find((i) => i && i.CNAME === 'current_inputs' && Array.isArray(i.VALUE));
        if (curInputsItem) {
          const vis = [];
          for (const ci of curInputsItem.VALUE) {
            if (ci && ci.NAME && ci.NAME.startsWith('HDMI-') && ci.VISIBLE !== false) {
              vis.push(ci.NAME);
            }
          }
          if (vis.length > 0) {
            return vis;
          }
        }
      }
    }
    return r.defaultVisiblePorts || ['HDMI-1', 'HDMI-2', 'HDMI-3'];
  }

  _cancelEntityRefresh(entityId) {
    if (!entityId || !this._refreshTimers || !Array.isArray(this._refreshTimers[entityId])) return;
    for (const tid of this._refreshTimers[entityId]) {
      clearTimeout(tid);
    }
    delete this._refreshTimers[entityId];
  }

  // Fires staggered HA entity refreshes after commands so state converges quickly without flooding the TV.
  _scheduleEntityRefresh(entityId, delays = [400, 1500, 3500, 7000]) {
    if (!this._hass || !entityId) return;
    this._refreshTimers = this._refreshTimers || {};
    this._cancelEntityRefresh(entityId);
    const timers = [];
    for (const delay of delays) {
      const tid = setTimeout(() => {
        if (this._hass) {
          this._hass.callService('homeassistant', 'update_entity', { entity_id: entityId });
        }
      }, delay);
      timers.push(tid);
    }
    this._refreshTimers[entityId] = timers;
  }

  _clearVolumeTimers() {
    if (this._volDragReleaseTimer) {
      clearTimeout(this._volDragReleaseTimer);
      this._volDragReleaseTimer = null;
    }
    this._volDragging = false;
    this._volDragRoom = null;
    this._volDragValue = null;
    if (this._volCommitTimers) {
      for (const k of Object.keys(this._volCommitTimers)) {
        clearTimeout(this._volCommitTimers[k]);
      }
      this._volCommitTimers = {};
    }
    if (this._volExpireTimers) {
      for (const k of Object.keys(this._volExpireTimers)) {
        clearTimeout(this._volExpireTimers[k]);
      }
      this._volExpireTimers = {};
    }
    if (this._refreshTimers) {
      for (const k of Object.keys(this._refreshTimers)) {
        this._cancelEntityRefresh(k);
      }
    }
  }

  // Builds a deterministic fingerprint of all room entities and local UI overrides to skip redundant renders.
  _computeStateSignature(hass) {
    const parts = [
      this._activeRoom,
      this._headphonesState,
      this._headphonesRoom,
      JSON.stringify(this._optimistic),
      JSON.stringify(this._manualNavMode),
      JSON.stringify(this._liveRokuApps)
    ];
    for (const key of Object.keys(this._rooms)) {
      const r = this._rooms[key];
      const tv = hass.states[r.tvEntity];
      const rk = r.rokuEntity ? hass.states[r.rokuEntity] : null;
      const inp = r.inputSensor ? hass.states[r.inputSensor] : null;
      const hp = r.headphonesSensor ? hass.states[r.headphonesSensor] : null;
      if (tv) {
        const srcListSig = r.platform === 'webos' ? JSON.stringify(tv.attributes.source_list || []) : '';
        parts.push(`${key}:tv:${tv.state}:${tv.attributes.volume_level}:${tv.attributes.is_volume_muted}:${tv.attributes.source}:${srcListSig}`);
      } else {
        parts.push(`${key}:tv:none`);
      }
      if (r.soundbarEntity) {
        const sb = hass.states[r.soundbarEntity];
        if (sb) {
          parts.push(`${key}:sb:${sb.state}:${sb.attributes.volume_level}:${sb.attributes.is_volume_muted}`);
        }
      }
      if (rk) {
        parts.push(`${key}:rk:${rk.state}:${rk.attributes.source}:${rk.attributes.app_name}:${rk.attributes.entity_picture}:${JSON.stringify(rk.attributes.source_list || [])}`);
      } else {
        parts.push(`${key}:rk:none`);
      }
      if (inp) {
        parts.push(`${key}:inp:${inp.state}:${JSON.stringify(inp.attributes.ITEMS || '')}`);
      }
      if (hp) {
        parts.push(`${key}:hp:${hp.state}`);
      }
    }
    const watchSensor = hass.states['sensor.watch_remote_status'];
    const activeSel = hass.states['input_select.active_roku'];
    parts.push(`watch:${watchSensor ? watchSensor.state : ''}:${activeSel ? activeSel.state : ''}`);
    return parts.join('|');
  }

  // === Room Switching, Power, Volume & Device Commands ===

  // Switches active room with a 2.5s anti-bounce lock, stops Private Listening on the old room, and syncs active_roku.
  _selectRoom(roomId) {
    if (!this._rooms[roomId]) return;
    if (this._volDragReleaseTimer) {
      clearTimeout(this._volDragReleaseTimer);
      this._volDragReleaseTimer = null;
    }
    this._volDragging = false;
    this._volDragRoom = null;
    this._volDragValue = null;
    if (this._headphonesState !== 'off' && this._headphonesRoom && this._headphonesRoom !== roomId) {
      // Stop Private Listening on previous room when switching rooms
      this._stopHeadphones();
    }
    this._activeRoom = roomId;
    this._roomSelectLockUntil = Date.now() + 2500;
    this._lastSignature = '';
    this._updateUI();
    void this._fetchLiveRokuApps(roomId, true);
    void this._fetchLiveVizioAudio(roomId, false);
    const activeSel = this._hass && this._hass.states['input_select.active_roku'];
    const opts = activeSel && activeSel.attributes && Array.isArray(activeSel.attributes.options)
      ? activeSel.attributes.options
      : [];
    if (activeSel && opts.includes(roomId)) {
      this._lastExternalWatchRoom = roomId;
      Promise.resolve(
        this._hass.callService('input_select', 'select_option', {
          entity_id: 'input_select.active_roku',
          option: roomId
        })
      ).catch(() => {});
    }
  }

  // Toggles TV power with optimistic state, cancelling in-flight SmartCast volume ramps on power-off and using WoL for webOS wake.
  _toggleTvPower() {
    if (!this._hass) return;
    const roomKey = this._activeRoom;
    const room = this._rooms[roomKey];
    const currentIsOn = this._getEffectiveTvState(roomKey) === 'on';
    const nextState = currentIsOn ? 'off' : 'on';
    const isWebosWake = !currentIsOn && room.platform === 'webos';
    const optMs = isWebosWake ? 35000 : 14000;

    this._optimistic[roomKey] = this._optimistic[roomKey] || {};
    this._optimistic[roomKey].power = {
      state: nextState,
      expires: Date.now() + optMs
    };
    if (nextState === 'off') {
      const wasInFlight = Boolean(this._optimistic[roomKey].volume && this._optimistic[roomKey].volume.inFlight);
      delete this._optimistic[roomKey].volume;
      if (this._lastKnownVolume) delete this._lastKnownVolume[roomKey];
      if (this._volCommitTimers && this._volCommitTimers[roomKey]) {
        clearTimeout(this._volCommitTimers[roomKey]);
        delete this._volCommitTimers[roomKey];
      }
      if (this._volExpireTimers && this._volExpireTimers[roomKey]) {
        clearTimeout(this._volExpireTimers[roomKey]);
        delete this._volExpireTimers[roomKey];
      }
      this._volReqSeq = this._volReqSeq || {};
      this._volReqSeq[roomKey] = (this._volReqSeq[roomKey] || 0) + 1;
      if (wasInFlight && room.platform !== 'webos') {
        this._apiGet('watch_remote', { cmd: 'cancel_volume', room: roomKey }).catch(() => {});
      }
    } else if (room.platform !== 'webos') {
      // Immediately fetch live SmartCast volume/mute so UI doesn't wait 15-30s for HA's vizio poll
      void this._fetchLiveVizioAudio(roomKey, true);
      setTimeout(() => {
        if (this._initialized) void this._fetchLiveVizioAudio(roomKey, true);
      }, 1800);
    }
    this._lastSignature = '';
    this._updateUI();

    if (isWebosWake && Array.isArray(room.wolMacs) && room.wolMacs.length) {
      this._apiGet('wol', {
        mac: room.wolMacs.join(','),
        entity_id: room.tvEntity || ''
      }).catch(() => {});
      // Also try HA turn_on only if the entity is currently available (not unavailable)
      const tvObj = this._hass.states[room.tvEntity];
      if (tvObj && tvObj.state !== 'unavailable') {
        Promise.resolve(
          this._hass.callService('media_player', 'turn_on', { entity_id: room.tvEntity })
        ).catch(() => {});
      }
      setTimeout(() => {
        if (this._initialized) {
          this._lastSignature = '';
          this._updateUI();
        }
      }, optMs + 500);
    } else {
      Promise.resolve(
        this._hass.callService('media_player', currentIsOn ? 'turn_off' : 'turn_on', {
          entity_id: room.tvEntity
        })
      ).catch(() => {});
    }
    this._scheduleEntityRefresh(room.tvEntity);
  }

  // Enforces the max volume cap, sets a step-mode optimistic lock, and serializes rapid +/- presses per room.
  _tvVolumeStep(dir) {
    if (!this._hass) return;
    const roomKey = this._activeRoom;
    const room = this._rooms[roomKey];
    if (!room) return;

    this._volCommitTimers = this._volCommitTimers || {};
    this._volExpireTimers = this._volExpireTimers || {};
    this._volStepQueues = this._volStepQueues || {};
    this._volStepPending = this._volStepPending || {};

    if (this._volCommitTimers[roomKey]) {
      clearTimeout(this._volCommitTimers[roomKey]);
      delete this._volCommitTimers[roomKey];
    }
    if (this._volExpireTimers[roomKey]) {
      clearTimeout(this._volExpireTimers[roomKey]);
      delete this._volExpireTimers[roomKey];
    }

    const now = Date.now();
    const maxVol = this._maxVolumePct || 70;
    const realVol = this._getRealTvVolume(roomKey);
    const curVol = this._getEffectiveTvVolume(roomKey);
    if (dir > 0 && curVol >= maxVol) {
      this._syncVolumeUI();
      return;
    }
    const nextVol = dir > 0
      ? Math.max(0, Math.min(maxVol, curVol + dir))
      : Math.max(0, Math.min(100, curVol + dir));
    const prevOpt = this._optimistic[roomKey] && this._optimistic[roomKey].volume;
    const base = (prevOpt && prevOpt.mode === 'step' && now <= prevOpt.expires) ? prevOpt.base : realVol;
    const optMs = 4000;

    this._optimistic[roomKey] = this._optimistic[roomKey] || {};
    this._optimistic[roomKey].volume = {
      value: nextVol,
      mode: 'step',
      base,
      dir: Math.sign(nextVol - (base !== null ? base : curVol)) || dir,
      lastActionAt: now,
      expires: now + optMs
    };
    if (dir > 0 && this._getEffectiveTvMuted(roomKey)) {
      this._optimistic[roomKey].muted = {
        value: false,
        expires: now + 4500
      };
    }

    this._syncVolumeUI();
    if (this._hass) {
      this._lastSignature = this._computeStateSignature(this._hass);
    }

    // Cancel stale polls and serialize rapid +/- presses so SmartCast/webOS never drops or reorders steps
    this._cancelEntityRefresh(room.tvEntity);
    this._volStepPending[roomKey] = (this._volStepPending[roomKey] || 0) + 1;

    const svc = dir > 0 ? 'volume_up' : 'volume_down';
    const audioEid = this._getAudioEntity(roomKey) || room.tvEntity;
    const prevChain = this._volStepQueues[roomKey] || Promise.resolve();
    this._volStepQueues[roomKey] = prevChain
      .catch(() => {})
      .then(() => {
        if (!this._hass) return;
        return Promise.resolve(
          this._hass.callService('media_player', svc, { entity_id: audioEid })
        ).catch(() => {});
      })
      .finally(() => {
        this._volStepPending[roomKey] = Math.max(0, (this._volStepPending[roomKey] || 1) - 1);
        if (this._volStepPending[roomKey] === 0 && audioEid === room.tvEntity) {
          this._scheduleEntityRefresh(room.tvEntity, [900, 2200, 4200]);
        }
      });

    this._volExpireTimers[roomKey] = setTimeout(() => {
      delete this._volExpireTimers[roomKey];
      const curOpt = this._optimistic[roomKey] && this._optimistic[roomKey].volume;
      if (curOpt && Date.now() > curOpt.expires) {
        delete this._optimistic[roomKey].volume;
        this._syncVolumeUI();
        if (this._hass) this._lastSignature = this._computeStateSignature(this._hass);
      }
    }, optMs + 120);
  }

  _tvToggleMute() {
    if (!this._hass) return;
    const roomKey = this._activeRoom;
    const room = this._rooms[roomKey];
    const nextMuted = !this._getEffectiveTvMuted(roomKey);

    this._optimistic[roomKey] = this._optimistic[roomKey] || {};
    this._optimistic[roomKey].muted = {
      value: nextMuted,
      expires: Date.now() + 8000
    };
    this._lastSignature = '';
    this._updateUI();

    const audioEid = this._getAudioEntity(roomKey) || room.tvEntity;
    this._hass.callService('media_player', 'volume_mute', {
      entity_id: audioEid,
      is_volume_muted: nextMuted
    });
    this._scheduleEntityRefresh(room.tvEntity);
  }

  // Debounces slider commits with sequence-token cancellation; uses HA volume_set for webOS and backend closed-loop SmartCast for Vizio.
  _tvSetVolume(pct, targetRoomKey = null) {
    if (!this._hass) return;
    const roomKey = targetRoomKey && this._rooms[targetRoomKey] ? targetRoomKey : this._activeRoom;
    const room = this._rooms[roomKey];
    if (!room) return;

    const maxVol = this._maxVolumePct || 70;
    const clamped = Math.max(0, Math.min(maxVol, Math.round(Number(pct))));
    const level = clamped / 100;
    const now = Date.now();
    const realVol = this._getRealTvVolume(roomKey);
    const isWebos = room.platform === 'webos';
    const optMs = isWebos ? 6500 : 50000;

    this._volCommitTimers = this._volCommitTimers || {};
    this._volExpireTimers = this._volExpireTimers || {};
    this._volReqSeq = this._volReqSeq || {};
    const seq = (this._volReqSeq[roomKey] || 0) + 1;
    this._volReqSeq[roomKey] = seq;

    this._optimistic[roomKey] = this._optimistic[roomKey] || {};
    this._optimistic[roomKey].volume = {
      value: clamped,
      mode: 'set',
      base: realVol,
      inFlight: !isWebos,
      lastActionAt: now,
      expires: now + optMs
    };
    if (clamped > 0 && this._getEffectiveTvMuted(roomKey)) {
      this._optimistic[roomKey].muted = {
        value: false,
        expires: now + optMs
      };
    }

    if (this._volCommitTimers[roomKey]) {
      clearTimeout(this._volCommitTimers[roomKey]);
      delete this._volCommitTimers[roomKey];
    }
    if (this._volExpireTimers[roomKey]) {
      clearTimeout(this._volExpireTimers[roomKey]);
      delete this._volExpireTimers[roomKey];
    }

    this._syncVolumeUI();
    if (this._hass) {
      this._lastSignature = this._computeStateSignature(this._hass);
    }

    this._volCommitTimers[roomKey] = setTimeout(() => {
      delete this._volCommitTimers[roomKey];
      if (!this._hass || this._volReqSeq[roomKey] !== seq) return;
      this._cancelEntityRefresh(room.tvEntity);

      if (isWebos) {
        Promise.resolve(
          this._hass.callService('media_player', 'volume_set', {
            entity_id: room.tvEntity,
            volume_level: level
          })
        ).then(() => {
          this._scheduleEntityRefresh(room.tvEntity, [1200, 3000, 5500]);
        }).catch(() => {
          const curOpt = this._optimistic[roomKey] && this._optimistic[roomKey].volume;
          if (curOpt && curOpt.lastActionAt === now) {
            delete this._optimistic[roomKey].volume;
            this._syncVolumeUI();
          }
          this._scheduleEntityRefresh(room.tvEntity, [400, 1500]);
        });
        return;
      }

      // Vizio rooms: use closed-loop SmartCast volume controller so HDMI-ARC soundbars
      // auto-calibrate step size, never drop CEC bursts, and never bounce through 0/100
      this._apiGet('watch_remote', {
        cmd: 'set_volume',
        room: roomKey,
        volume: String(clamped)
      }).then((data) => {
        if (this._volReqSeq[roomKey] !== seq) return;
        if (data && data.cancelled) return;
        if (data && data.ok && typeof data.volume === 'number') {
          const finalVol = Math.max(0, Math.min(100, Math.round(data.volume)));
          this._lastKnownVolume = this._lastKnownVolume || {};
          this._lastKnownVolume[roomKey] = finalVol;
          this._liveVizioAudio = this._liveVizioAudio || {};
          this._liveVizioAudio[roomKey] = {
            volume: finalVol,
            muted: finalVol > 0 ? false : (finalVol === 0 ? true : null),
            ts: Date.now()
          };
          this._optimistic[roomKey] = this._optimistic[roomKey] || {};
          this._optimistic[roomKey].volume = {
            value: finalVol,
            mode: 'set',
            base: null,
            inFlight: false,
            lastActionAt: Date.now(),
            expires: Date.now() + 4000
          };
          if (finalVol > 0 && (data.unmuted || (this._optimistic[roomKey].muted && this._optimistic[roomKey].muted.value === false))) {
            this._optimistic[roomKey].muted = {
              value: false,
              expires: Date.now() + 4500
            };
          }
          this._syncVolumeUI();
          if (this._hass) {
            this._lastSignature = this._computeStateSignature(this._hass);
          }
          this._scheduleEntityRefresh(room.tvEntity, [1200, 3500]);
        } else {
          // Fallback to HA service if TV is unreachable over SmartCast
          Promise.resolve(
            this._hass.callService('media_player', 'volume_set', {
              entity_id: room.tvEntity,
              volume_level: level
            })
          ).catch(() => {});
          const curOpt = this._optimistic[roomKey] && this._optimistic[roomKey].volume;
          if (curOpt && curOpt.lastActionAt === now) {
            curOpt.inFlight = false;
            curOpt.expires = Date.now() + 4500;
          }
          this._scheduleEntityRefresh(room.tvEntity, [1500, 3500]);
        }
      }).catch(() => {
        if (this._volReqSeq[roomKey] !== seq) return;
        const curOpt = this._optimistic[roomKey] && this._optimistic[roomKey].volume;
        if (curOpt && curOpt.lastActionAt === now) {
          delete this._optimistic[roomKey].volume;
          this._syncVolumeUI();
        }
        this._scheduleEntityRefresh(room.tvEntity, [800, 2500]);
      });
    }, 120);

    this._volExpireTimers[roomKey] = setTimeout(() => {
      delete this._volExpireTimers[roomKey];
      const curOpt = this._optimistic[roomKey] && this._optimistic[roomKey].volume;
      if (curOpt && Date.now() > curOpt.expires) {
        delete this._optimistic[roomKey].volume;
        this._syncVolumeUI();
        if (this._hass) this._lastSignature = this._computeStateSignature(this._hass);
      }
    }, optMs + 150);
  }

  _tvSelectInput(inputName) {
    if (!this._hass || !inputName) return;
    const roomKey = this._activeRoom;
    const room = this._rooms[roomKey];

    this._optimistic[roomKey] = this._optimistic[roomKey] || {};
    this._optimistic[roomKey].source = {
      value: inputName,
      expires: Date.now() + 10000
    };
    delete this._manualNavMode[roomKey];
    this._lastKnownSource[roomKey] = inputName;
    this._lastSignature = '';
    this._updateUI();

    this._hass.callService('media_player', 'select_source', {
      entity_id: room.tvEntity,
      source: inputName
    });
    this._scheduleEntityRefresh(room.tvEntity);
  }

  // Prefers HA remote.send_command and falls back to raw ECP rest_command.roku_keypress when unavailable.
  _sendRokuCommand(cmd) {
    if (!this._hass || !cmd) return;
    const room = this._rooms[this._activeRoom];
    const rkRemote = this._hass.states[room.rokuRemote];
    if (rkRemote && rkRemote.state !== 'unavailable') {
      this._hass.callService('remote', 'send_command', {
        entity_id: room.rokuRemote,
        command: cmd
      });
    } else {
      const ecpMap = {
        up: 'Up', down: 'Down', left: 'Left', right: 'Right',
        select: 'Select', back: 'Back', home: 'Home', info: 'Info',
        replay: 'InstantReplay', play: 'Play', reverse: 'Rev', forward: 'Fwd',
        search: 'Search'
      };
      this._hass.callService('rest_command', 'roku_keypress', {
        ip: room.rokuIp,
        key: ecpMap[cmd] || cmd
      });
    }
  }

  _sendVizioCommand(cmd) {
    if (!this._hass || !cmd) return;
    const roomKey = this._activeRoom;
    const room = this._rooms[roomKey];
    if (cmd === 'smartcast') {
      this._optimistic[roomKey] = this._optimistic[roomKey] || {};
      this._optimistic[roomKey].source = {
        value: 'SMARTCAST',
        expires: Date.now() + 10000
      };
      this._lastSignature = '';
      this._updateUI();
    }
    this._hass.callService('remote', 'send_command', {
      entity_id: room.tvRemote,
      command: cmd
    });
    this._scheduleEntityRefresh(room.tvEntity);
  }

  _launchRokuApp(sourceName, appId = null) {
    if (!this._hass) return;
    const room = this._rooms[this._activeRoom];
    if (appId && room.rokuIp) {
      this._apiGet('launch', { ip: room.rokuIp, id: appId }).catch(() => {});
    } else if (sourceName) {
      const liveList = this._liveRokuApps[this._activeRoom];
      const matched = Array.isArray(liveList) && liveList.find((a) => a.name === sourceName || a.id === sourceName);
      if (matched && matched.id && room.rokuIp) {
        this._apiGet('launch', { ip: room.rokuIp, id: matched.id }).catch(() => {});
      } else {
        this._hass.callService('media_player', 'select_source', {
          entity_id: room.rokuEntity,
          source: sourceName
        });
      }
    }
    this._scheduleEntityRefresh(room.rokuEntity);
  }

  _sendWebosCommand(cmd) {
    if (!this._hass || !cmd) return;
    const room = this._rooms[this._activeRoom];
    if (!room || room.platform !== 'webos') return;
    if (cmd === 'play') {
      this._hass.callService('media_player', 'media_play_pause', {
        entity_id: room.tvEntity
      });
      return;
    }
    const btnMap = {
      up: 'UP',
      down: 'DOWN',
      left: 'LEFT',
      right: 'RIGHT',
      select: 'ENTER',
      ok: 'ENTER',
      back: 'BACK',
      home: 'HOME',
      exit: 'EXIT',
      menu: 'MENU',
      info: 'INFO',
      cc: 'CC',
      reverse: 'REWIND',
      forward: 'FASTFORWARD',
      pause: 'PAUSE'
    };
    const lgBtn = btnMap[cmd] || cmd.toUpperCase();
    this._hass.callService('webostv', 'button', {
      entity_id: room.tvEntity,
      button: lgBtn
    });
  }

  // Launches an LG webOS app or input; delegates to backend WoL + auto-heal + launch if the TV is off or unavailable.
  _launchWebosApp(sourceName, appId = null) {
    if (!this._hass) return;
    const roomKey = this._activeRoom;
    const room = this._rooms[roomKey];
    if (!room || room.platform !== 'webos') return;
    const tvObj = this._hass.states[room.tvEntity];
    const isRealActive = Boolean(tvObj && this._isTvActiveState(tvObj.state));

    const srcList = (tvObj && tvObj.attributes && Array.isArray(tvObj.attributes.source_list))
      ? tvObj.attributes.source_list
      : [];
    const matchedSrc = sourceName
      ? srcList.find((s) => s.toLowerCase() === String(sourceName).toLowerCase())
      : null;

    this._optimistic[roomKey] = this._optimistic[roomKey] || {};
    if (!isRealActive) {
      this._optimistic[roomKey].power = {
        state: 'on',
        expires: Date.now() + 35000
      };
    }
    if (sourceName) {
      this._optimistic[roomKey].source = {
        value: matchedSrc || sourceName,
        expires: Date.now() + 18000
      };
    }
    this._lastSignature = '';
    this._updateUI();

    const triggerBackendWakeAndLaunch = (doWake) => {
      this._apiGet('wol', {
        mac: Array.isArray(room.wolMacs) ? room.wolMacs.join(',') : '',
        entity_id: room.tvEntity || '',
        launch_source: matchedSrc || sourceName || '',
        launch_app_id: appId || '',
        wake: doWake ? '1' : '0'
      }).catch(() => {});
    };

    if (!isRealActive) {
      // TV is off, unavailable, or still booting from WoL: let backend wake, auto-heal IP/reload webostv, and launch once ready
      triggerBackendWakeAndLaunch(true);
      this._scheduleEntityRefresh(room.tvEntity);
      return;
    }

    const tryFallbackCommand = () => {
      if (appId) {
        return Promise.resolve(
          this._hass.callService('webostv', 'command', {
            entity_id: room.tvEntity,
            command: 'system.launcher/launch',
            payload: { id: appId }
          })
        ).catch(() => triggerBackendWakeAndLaunch(false));
      }
      triggerBackendWakeAndLaunch(false);
      return Promise.resolve();
    };

    if (matchedSrc) {
      Promise.resolve(
        this._hass.callService('media_player', 'select_source', {
          entity_id: room.tvEntity,
          source: matchedSrc
        })
      ).catch(() => tryFallbackCommand());
    } else if (appId) {
      void tryFallbackCommand();
    } else if (sourceName) {
      Promise.resolve(
        this._hass.callService('media_player', 'select_source', {
          entity_id: room.tvEntity,
          source: sourceName
        })
      ).catch(() => triggerBackendWakeAndLaunch(false));
    }
    this._scheduleEntityRefresh(room.tvEntity);
  }

  _getWebosSingleInput(roomKey) {
    const r = this._rooms[roomKey];
    const tvObj = this._hass && r ? this._hass.states[r.tvEntity] : null;
    const srcList = (tvObj && tvObj.attributes && Array.isArray(tvObj.attributes.source_list))
      ? tvObj.attributes.source_list
      : [];
    const hdmiSources = srcList.filter((s) => /hdmi/i.test(String(s)));
    const curSrc = this._getEffectiveTvSource(roomKey);
    if (curSrc && hdmiSources.includes(curSrc)) {
      return curSrc;
    }
    if (hdmiSources.length > 0) {
      return hdmiSources[0];
    }
    return (r && r.defaultInput) || 'HDMI 1';
  }

  // === Live Device Keyboard (Roku ECP-2 / Vizio SmartCast / LG webOS) ===

  _getKeyboardTarget() {
    if (this._isWebosRoom(this._activeRoom)) {
      return 'webos';
    }
    if (this._kbTargetOverride === 'roku' || this._kbTargetOverride === 'vizio') {
      return this._kbTargetOverride;
    }
    return this._getEffectiveNavMode(this._activeRoom || 'master_bedroom');
  }

  _setKeyboardStatus(msg, isErr = false) {
    const el = this.shadowRoot && this.shadowRoot.getElementById('remoteKbStatus');
    if (!el) return;
    el.textContent = msg;
    el.style.color = isErr ? '#fca5a5' : '#94a3b8';
    if (this._kbStatusTimer) clearTimeout(this._kbStatusTimer);
    if (msg) {
      this._kbStatusTimer = setTimeout(() => {
        if (el && this._kbOpen) {
          const tgt = this._getKeyboardTarget();
          const rm = this._rooms[this._activeRoom];
          el.style.color = '#94a3b8';
          const lbl = tgt === 'webos' ? 'LG webOS TV' : (tgt === 'vizio' ? 'Vizio TV' : 'Roku');
          el.textContent = `Live typing → ${rm ? rm.shortName : ''} ${lbl}`;
        }
      }, 2400);
    }
  }

  _updateKeyboardUI() {
    if (!this.shadowRoot) return;
    const dock = this.shadowRoot.getElementById('keyboardDock');
    const navBtn = this.shadowRoot.getElementById('navKeyboardBtn');
    const rkBtn = this.shadowRoot.getElementById('rokuKeyboardBtn');
    const lgBtn = this.shadowRoot.getElementById('lgKeyboardBtn');
    const vzBtn = this.shadowRoot.getElementById('vizioKeyboardBtn');
    const targetPill = this.shadowRoot.getElementById('kbTargetPill');
    const searchBtn = this.shadowRoot.getElementById('kbSearchBtn');
    const inputEl = this.shadowRoot.getElementById('remoteKbInput');

    const tgt = this._getKeyboardTarget();
    const rm = this._rooms[this._activeRoom] || {};

    if (dock) {
      dock.classList.toggle('open', this._kbOpen);
      dock.classList.toggle('target-vizio', tgt === 'vizio' || tgt === 'webos');
    }
    [navBtn, rkBtn, lgBtn, vzBtn].forEach((b) => {
      if (b) b.classList.toggle('kb-active', this._kbOpen);
    });
    if (navBtn) {
      navBtn.classList.toggle('target-vizio', tgt === 'vizio' || tgt === 'webos');
    }
    if (targetPill) {
      if (tgt === 'webos') {
        targetPill.textContent = `🔴 ${rm.shortName || ''} LG TV`;
        targetPill.className = 'kb-target-pill webos';
      } else {
        targetPill.textContent = tgt === 'vizio' ? `📺 ${rm.shortName || ''} Vizio TV` : `🟣 ${rm.shortName || ''} Roku`;
        targetPill.className = `kb-target-pill ${tgt === 'vizio' ? 'vizio' : 'roku'}`;
      }
    }
    if (searchBtn) {
      searchBtn.textContent = (tgt === 'vizio' || tgt === 'webos') ? '✓ OK' : '🔍 Search';
    }
    if (inputEl) {
      inputEl.placeholder = tgt === 'webos'
        ? `Type for ${rm.shortName || ''} LG TV...`
        : (tgt === 'vizio'
          ? `Type for ${rm.shortName || ''} Vizio SmartCast...`
          : `Type for ${rm.shortName || ''} Roku...`);
    }
  }

  _openOrToggleKeyboard(forceTarget = null) {
    const inputEl = this.shadowRoot && this.shadowRoot.getElementById('remoteKbInput');
    if (this._kbOpen && (!forceTarget || forceTarget === this._getKeyboardTarget())) {
      this._closeKeyboard();
      return;
    }
    this._kbTargetOverride = forceTarget || null;
    this._kbOpen = true;
    this._updateKeyboardUI();
    if (inputEl) {
      // Synchronous focus inside user click gesture guarantees iOS / Android pops up the native keyboard!
      if (!inputEl.value) {
        inputEl.value = this._kbSentinel;
      }
      this._kbPrevVal = inputEl.value;
      inputEl.focus({ preventScroll: false });
      try {
        const end = inputEl.value.length;
        inputEl.setSelectionRange(end, end);
      } catch (_) {}
    }
    const tgt = this._getKeyboardTarget();
    const rm = this._rooms[this._activeRoom];
    this._setKeyboardStatus(`Live typing → ${rm ? rm.shortName : ''} ${tgt === 'vizio' ? 'Vizio TV' : 'Roku'}`);
  }

  _closeKeyboard() {
    this._kbOpen = false;
    this._kbTargetOverride = null;
    const inputEl = this.shadowRoot && this.shadowRoot.getElementById('remoteKbInput');
    if (inputEl) {
      inputEl.blur();
      inputEl.value = '';
      this._kbPrevVal = this._kbSentinel;
    }
    this._updateKeyboardUI();
  }

  // Serializes outbound text and control keys through a promise queue so rapid typing arrives in order.
  _enqueueRemoteType({ text = '', key = '' }) {
    const roomKey = this._activeRoom;
    const room = this._rooms[roomKey];
    if (!room) return;
    const target = this._getKeyboardTarget();
    if (!text && !key) return;

    this._kbQueue = this._kbQueue
      .then(async () => {
        const params = {
          target,
          room: roomKey,
          ip: room.rokuIp || '',
          tv_entity: room.tvEntity || '',
          tv_remote: room.tvRemote || '',
        };
        if (text) params.text = text;
        if (key) params.key = key;
        const resp = await this._apiGet('remote_type', params, { raw: true });
        if (resp.ok) {
          const preview = text ? `"${text.length > 22 ? text.slice(0, 22) + '…' : text}"` : key;
          this._setKeyboardStatus(`✓ Sent ${preview} → ${room.shortName} ${target === 'vizio' ? 'Vizio' : 'Roku'}`);
        } else {
          this._setKeyboardStatus(`⚠️ Failed to send to ${target === 'vizio' ? 'Vizio TV' : 'Roku'}`, true);
        }
      })
      .catch(() => {
        this._setKeyboardStatus('⚠️ Network error sending keystrokes', true);
      });
  }

  // Diffs input against the prior value using an invisible zero-width sentinel so mobile Backspace on empty, paste, and autocorrect work reliably.
  _handleKeyboardInput(e) {
    const inputEl = e.target;
    if (!inputEl) return;
    const nextVal = inputEl.value;
    const prevVal = this._kbPrevVal || this._kbSentinel;

    // 1. User pressed iOS/Android Backspace on an empty box (deleted the invisible sentinel!)
    if (nextVal.length === 0) {
      this._enqueueRemoteType({ key: 'Backspace' });
      inputEl.value = this._kbSentinel;
      this._kbPrevVal = this._kbSentinel;
      try { inputEl.setSelectionRange(1, 1); } catch (_) {}
      return;
    }

    const cleanPrev = prevVal.replace(/\u200B/g, '');
    const cleanNext = nextVal.replace(/\u200B/g, '');

    if (cleanNext === cleanPrev) {
      this._kbPrevVal = nextVal;
      return;
    }

    // Compute longest common prefix to handle typing, autocorrect replacements, paste, dictation & backspace cleanly
    let common = 0;
    const minLen = Math.min(cleanPrev.length, cleanNext.length);
    while (common < minLen && cleanPrev[common] === cleanNext[common]) {
      common++;
    }
    const delCount = cleanPrev.length - common;
    const added = cleanNext.slice(common);

    for (let i = 0; i < delCount; i++) {
      this._enqueueRemoteType({ key: 'Backspace' });
    }
    if (added) {
      this._enqueueRemoteType({ text: added });
    }

    // Ensure leading sentinel always remains present so subsequent backspaces on empty still fire
    if (!nextVal.startsWith(this._kbSentinel)) {
      inputEl.value = this._kbSentinel + cleanNext;
      try {
        const end = inputEl.value.length;
        inputEl.setSelectionRange(end, end);
      } catch (_) {}
    }
    this._kbPrevVal = inputEl.value;
  }

  // === Shadow DOM Skeleton & Event Wiring ===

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

        .remote-shell {
          width: 100%;
          max-width: 430px;
          margin: 0 auto;
          background: linear-gradient(160deg, #161923 0%, #0d0f17 55%, #090b10 100%);
          border-radius: clamp(22px, 6vw, 32px);
          padding: clamp(10px, 1.8vh, 18px) clamp(10px, 3.2vw, 16px) clamp(12px, 2.2vh, 22px);
          color: #f8fafc;
          box-shadow:
            0 24px 60px rgba(0, 0, 0, 0.65),
            inset 0 1px 1px rgba(255, 255, 255, 0.12),
            0 0 0 1px rgba(255, 255, 255, 0.06);
          position: relative;
          overflow: hidden;
          box-sizing: border-box;
          display: grid;
          grid-template-columns: 1fr;
          grid-template-areas:
            "header"
            "tvdeck"
            "navdeck"
            "appsdeck";
          gap: clamp(8px, 1.3vh, 14px);
          transition: max-width 0.25s ease, padding 0.2s ease;
        }

        .remote-shell::before {
          content: "";
          position: absolute;
          top: -90px;
          right: -90px;
          width: 240px;
          height: 240px;
          background: radial-gradient(circle, rgba(56, 189, 248, 0.12) 0%, transparent 70%);
          pointer-events: none;
        }

        .zone-header   { grid-area: header; min-width: 0; }
        .zone-tvdeck   { grid-area: tvdeck; min-width: 0; }
        .zone-navdeck  { grid-area: navdeck; min-width: 0; display: flex; flex-direction: column; justify-content: center; }
        .zone-appsdeck { grid-area: appsdeck; min-width: 0; }

        /* =========================================================
           RESPONSIVE LAYOUT MODES
           ========================================================= */

        /* 1. TABLET / MEDIUM WIDE (2-Column Console) */
        .remote-shell.mode-wide {
          max-width: 880px;
          padding: 22px 24px;
          grid-template-columns: 1.05fr 0.95fr;
          grid-template-areas:
            "header   header"
            "tvdeck   navdeck"
            "appsdeck navdeck";
          column-gap: 24px;
          row-gap: 16px;
          align-items: start;
        }
        .remote-shell.mode-wide .zone-header {
          display: grid;
          grid-template-columns: 1fr 1.15fr;
          gap: 16px;
          align-items: center;
        }
        .remote-shell.mode-wide .room-tabs,
        .remote-shell.mode-wide .oled-panel {
          margin-bottom: 0;
        }

        /* 2. DESKTOP / LARGE TABLET LANDSCAPE (3-Column Command Center) */
        .remote-shell.mode-ultrawide {
          max-width: 1220px;
          padding: 24px 28px;
          grid-template-columns: 1fr 340px 1.05fr;
          grid-template-areas:
            "header  header  header"
            "tvdeck  navdeck appsdeck";
          column-gap: 28px;
          row-gap: 20px;
          align-items: stretch;
        }
        .remote-shell.mode-ultrawide .zone-header {
          display: grid;
          grid-template-columns: 420px 1fr;
          gap: 24px;
          align-items: center;
        }
        .remote-shell.mode-ultrawide .room-tabs,
        .remote-shell.mode-ultrawide .oled-panel {
          margin-bottom: 0;
        }

        /* 3. PHONE LANDSCAPE (Compact Side-by-Side Cockpit, Zero Vertical Scroll) */
        .remote-shell.mode-phone-landscape {
          max-width: 100%;
          border-radius: 24px;
          padding: 10px 14px;
          grid-template-columns: 1.12fr 0.88fr;
          grid-template-areas:
            "header   navdeck"
            "tvdeck   navdeck"
            "appsdeck navdeck";
          column-gap: 16px;
          row-gap: 8px;
          align-items: center;
        }
        .remote-shell.mode-phone-landscape .room-tabs {
          margin-bottom: 6px;
          padding: 3px;
        }
        .remote-shell.mode-phone-landscape .room-tab {
          padding: 6px 4px;
          font-size: 11px;
        }
        .remote-shell.mode-phone-landscape .oled-panel {
          padding: 8px 12px;
          margin-bottom: 0;
          border-radius: 16px;
        }
        .remote-shell.mode-phone-landscape .app-thumb {
          width: 34px;
          height: 34px;
        }
        .remote-shell.mode-phone-landscape .oled-room-title {
          font-size: 13px;
        }
        .remote-shell.mode-phone-landscape .power-btn {
          width: 36px;
          height: 36px;
        }
        .remote-shell.mode-phone-landscape .section-header {
          margin-bottom: 4px;
          font-size: 9.5px;
        }
        .remote-shell.mode-phone-landscape .input-bar {
          margin-bottom: 8px;
          gap: 6px;
        }
        .remote-shell.mode-phone-landscape .input-pill {
          padding: 6px 4px;
          border-radius: 10px;
        }
        .remote-shell.mode-phone-landscape .input-pill-name {
          font-size: 11px;
        }
        .remote-shell.mode-phone-landscape .volume-deck {
          padding: 8px 10px;
          margin-bottom: 0;
          border-radius: 14px;
        }
        .remote-shell.mode-phone-landscape .vol-controls-row {
          margin-bottom: 6px;
          gap: 6px;
        }
        .remote-shell.mode-phone-landscape .vol-btn {
          padding: 6px 0;
          font-size: 11.5px;
          border-radius: 10px;
        }
        .remote-shell.mode-phone-landscape .dpad-ring {
          width: 156px;
          height: 156px;
          grid-template-columns: 1fr 62px 1fr;
          grid-template-rows: 1fr 62px 1fr;
        }
        .remote-shell.mode-phone-landscape .dpad-ok {
          width: 62px;
          height: 62px;
          font-size: 12.5px;
        }
        .remote-shell.mode-phone-landscape .corner-btn {
          min-width: 58px;
          height: 34px;
          font-size: 10.5px;
          border-radius: 12px;
          padding: 0 7px;
        }
        .remote-shell.mode-phone-landscape .nav-stage {
          margin-bottom: 8px;
        }
        .remote-shell.mode-phone-landscape .utility-bar {
          margin-bottom: 6px;
          gap: 6px;
        }
        .remote-shell.mode-phone-landscape .transport-bar {
          margin-bottom: 0;
          gap: 6px;
        }
        .remote-shell.mode-phone-landscape .transport-btn {
          padding: 7px 4px;
          border-radius: 10px;
          font-size: 10.5px;
        }
        .remote-shell.mode-phone-landscape .apps-grid {
          grid-template-columns: repeat(6, 1fr);
          gap: 5px;
          margin-bottom: 6px;
        }
        .remote-shell.mode-phone-landscape .app-logo-btn {
          height: 36px;
          border-radius: 10px;
          padding: 2px;
        }
        .remote-shell.mode-phone-landscape .all-apps-select {
          padding: 6px 10px;
          font-size: 11px;
        }

        /* =========================================================
           COMPONENT STYLES
           ========================================================= */

        /* Room Selector Tabs */
        .room-tabs {
          display: grid;
          grid-template-columns: repeat(5, minmax(0, 1fr));
          gap: 3px;
          background: rgba(255, 255, 255, 0.04);
          padding: 4px;
          border-radius: 16px;
          border: 1px solid rgba(255, 255, 255, 0.07);
          margin-bottom: clamp(8px, 1.2vh, 14px);
        }
        .room-tab {
          appearance: none;
          border: none;
          background: transparent;
          color: #94a3b8;
          font-size: clamp(9.5px, 2.4vw, 11.5px);
          font-weight: 600;
          padding: clamp(7px, 1vh, 9px) 2px;
          border-radius: 12px;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: clamp(3px, 0.8vw, 5px);
          white-space: nowrap;
          min-width: 0;
          transition: all 0.2s cubic-bezier(0.2, 0.8, 0.2, 1);
          letter-spacing: 0.01em;
        }
        .room-tab:hover {
          color: #e2e8f0;
        }
        .room-tab.active {
          background: linear-gradient(135deg, rgba(56, 189, 248, 0.22), rgba(99, 102, 241, 0.22));
          color: #ffffff;
          box-shadow:
            0 4px 14px rgba(0, 0, 0, 0.35),
            inset 0 0 0 1px rgba(56, 189, 248, 0.45);
        }
        .status-dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: #475569;
          transition: all 0.2s ease;
          flex-shrink: 0;
        }
        .status-dot.on {
          background: #22c55e;
          box-shadow: 0 0 8px #22c55e;
        }

        /* OLED Status Display + Power Header */
        .oled-panel {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          background: rgba(8, 10, 15, 0.78);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: clamp(18px, 4.5vw, 22px);
          padding: clamp(9px, 1.3vh, 13px) clamp(10px, 2.8vw, 15px);
          box-shadow: inset 0 2px 10px rgba(0, 0, 0, 0.6);
        }
        .oled-info {
          display: flex;
          align-items: center;
          gap: clamp(8px, 2.2vw, 12px);
          flex: 1;
          min-width: 0;
        }
        .app-thumb {
          width: clamp(36px, 9.5vw, 44px);
          height: clamp(36px, 9.5vw, 44px);
          border-radius: 12px;
          background: linear-gradient(135deg, #27173a 0%, #130d21 100%);
          border: 1px solid rgba(168, 85, 247, 0.32);
          display: flex;
          align-items: center;
          justify-content: center;
          overflow: hidden;
          flex-shrink: 0;
          box-shadow: inset 0 1px 2px rgba(255, 255, 255, 0.1);
        }
        .app-thumb.vizio-thumb {
          background: linear-gradient(135deg, #16222f 0%, #0a1017 100%);
          border-color: rgba(56, 189, 248, 0.38);
        }
        .app-thumb.lg-thumb {
          background: linear-gradient(135deg, #3b0d20 0%, #190710 100%);
          border-color: rgba(244, 63, 94, 0.48);
        }
        .app-thumb img {
          width: 100%;
          height: 100%;
          object-fit: cover;
        }
        .roku-emblem {
          font-size: 11px;
          font-weight: 900;
          letter-spacing: 0.06em;
          color: #e9d5ff;
          text-shadow: 0 0 10px rgba(168, 85, 247, 0.6);
        }
        .vizio-emblem {
          font-size: 10.5px;
          font-weight: 900;
          letter-spacing: 0.11em;
          color: #e0f2fe;
          text-shadow: 0 0 10px rgba(56, 189, 248, 0.55);
        }
        .lg-emblem {
          font-size: 12px;
          font-weight: 900;
          letter-spacing: 0.08em;
          color: #fda4af;
          text-shadow: 0 0 10px rgba(244, 63, 94, 0.6);
        }
        .nav-mode-pill.active-lg {
          background: rgba(244, 63, 94, 0.22);
          color: #ffe4e6;
          border: 1px solid rgba(244, 63, 94, 0.45);
        }
        .kb-target-pill.webos {
          background: rgba(244, 63, 94, 0.2);
          border-color: rgba(244, 63, 94, 0.45);
          color: #ffe4e6;
        }
        .oled-text {
          flex: 1;
          min-width: 0;
        }
        .oled-room-title {
          font-size: clamp(13px, 3.6vw, 15px);
          font-weight: 700;
          color: #f8fafc;
          display: flex;
          align-items: center;
          gap: 6px;
          white-space: nowrap;
          min-width: 0;
        }
        #roomTitleText {
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          min-width: 0;
          flex-shrink: 1;
        }
        .tv-badge {
          font-size: clamp(9px, 2.3vw, 10.5px);
          font-weight: 700;
          padding: 2px 6px;
          border-radius: 99px;
          text-transform: uppercase;
          letter-spacing: 0.04em;
          background: rgba(148, 163, 184, 0.14);
          color: #94a3b8;
          border: 1px solid rgba(148, 163, 184, 0.25);
          transition: all 0.15s ease;
          flex-shrink: 0;
          max-width: 120px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .tv-badge.on {
          background: rgba(34, 197, 94, 0.16);
          color: #4ade80;
          border-color: rgba(34, 197, 94, 0.4);
        }
        .oled-sub {
          font-size: clamp(11px, 3vw, 12.5px);
          color: #94a3b8;
          margin-top: 2px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .oled-sub.pl-active {
          color: #d8b4fe;
          font-weight: 600;
        }

        /* Power Button */
        .power-btn {
          width: clamp(38px, 10vw, 46px);
          height: clamp(38px, 10vw, 46px);
          border-radius: 50%;
          border: 1px solid rgba(239, 68, 68, 0.35);
          background: radial-gradient(circle at 30% 30%, #2a161b, #170d10);
          color: #f87171;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: all 0.15s ease;
          flex-shrink: 0;
          box-shadow: 0 4px 12px rgba(0, 0, 0, 0.4);
        }
        .power-btn.on {
          border-color: rgba(34, 197, 94, 0.55);
          background: radial-gradient(circle at 30% 30%, #132a1c, #0b1911);
          color: #4ade80;
          box-shadow: 0 0 18px rgba(34, 197, 94, 0.28);
        }
        .power-btn:active {
          transform: scale(0.90);
        }

        /* Section Label */
        .section-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          font-size: clamp(9.5px, 2.5vw, 11px);
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.08em;
          color: #64748b;
          margin: 0 4px clamp(5px, 0.8vh, 8px);
        }

        /* Vizio HDMI Input Bar */
        .input-bar {
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 6px;
          margin-bottom: clamp(8px, 1.2vh, 14px);
        }
        .input-pill {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.08);
          background: rgba(255, 255, 255, 0.04);
          color: #e2e8f0;
          padding: clamp(6px, 0.9vh, 9px) 6px;
          border-radius: 13px;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 2px;
          transition: all 0.15s ease;
          min-width: 0;
        }
        .input-pill-name {
          font-size: clamp(11px, 3vw, 12px);
          font-weight: 700;
          color: inherit;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          max-width: 100%;
        }
        .input-pill-port {
          font-size: 9.5px;
          font-weight: 600;
          color: #64748b;
          letter-spacing: 0.04em;
        }
        .input-pill:hover {
          background: rgba(255, 255, 255, 0.09);
        }
        .input-pill:active {
          transform: scale(0.95);
        }
        .input-pill.active {
          background: rgba(56, 189, 248, 0.18);
          color: #38bdf8;
          border-color: rgba(56, 189, 248, 0.55);
          box-shadow: 0 0 14px rgba(56, 189, 248, 0.18);
        }
        .input-pill.active .input-pill-port {
          color: #7dd3fc;
        }

        /* Vizio Volume Deck */
        .volume-deck {
          background: rgba(255, 255, 255, 0.035);
          border: 1px solid rgba(255, 255, 255, 0.07);
          border-radius: 18px;
          padding: clamp(8px, 1.2vh, 12px) clamp(10px, 2.8vw, 14px);
        }
        .vol-controls-row {
          display: grid;
          grid-template-columns: 1fr 1fr 1fr;
          gap: 6px;
          margin-bottom: clamp(6px, 0.9vh, 10px);
        }
        .vol-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.09);
          background: linear-gradient(180deg, #242938 0%, #181c26 100%);
          color: #f1f5f9;
          border-radius: 12px;
          padding: clamp(7px, 1vh, 10px) 0;
          font-size: clamp(11.5px, 3.1vw, 13px);
          font-weight: 700;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          box-shadow: 0 3px 8px rgba(0, 0, 0, 0.35);
          transition: transform 0.12s ease, background 0.15s ease;
        }
        .vol-btn:active {
          transform: scale(0.95);
        }
        .vol-btn.muted {
          background: rgba(239, 68, 68, 0.22);
          border-color: rgba(239, 68, 68, 0.5);
          color: #fca5a5;
        }
        .vol-slider-row {
          display: flex;
          align-items: center;
          gap: 10px;
        }
        .vol-slider {
          flex: 1;
          -webkit-appearance: none;
          appearance: none;
          height: 6px;
          border-radius: 99px;
          background: rgba(255, 255, 255, 0.12);
          outline: none;
          touch-action: none;
        }
        .vol-slider::-webkit-slider-thumb {
          -webkit-appearance: none;
          appearance: none;
          width: 18px;
          height: 18px;
          border-radius: 50%;
          background: #38bdf8;
          cursor: pointer;
          box-shadow: 0 0 10px rgba(56, 189, 248, 0.6);
        }
        .vol-pct {
          font-size: 12px;
          font-weight: 700;
          color: #94a3b8;
          width: 36px;
          text-align: right;
        }

        /* Swipeable Dual-Mode Navigation Switcher Header */
        .nav-mode-bar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          margin: 0 2px clamp(6px, 0.9vh, 10px);
        }
        .nav-mode-pills {
          display: inline-flex;
          background: rgba(255, 255, 255, 0.045);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: 14px;
          padding: 3px;
          gap: 4px;
        }
        .nav-mode-pill {
          appearance: none;
          border: none;
          background: transparent;
          color: #94a3b8;
          font-size: clamp(10.5px, 2.8vw, 11.5px);
          font-weight: 700;
          padding: clamp(5px, 0.8vh, 6px) clamp(9px, 2.5vw, 12px);
          border-radius: 11px;
          cursor: pointer;
          transition: all 0.18s ease;
        }
        .nav-mode-pill.active-roku {
          background: rgba(168, 85, 247, 0.25);
          color: #f3e8ff;
          box-shadow: inset 0 0 0 1px rgba(168, 85, 247, 0.55);
        }
        .nav-mode-pill.active-vizio {
          background: rgba(56, 189, 248, 0.22);
          color: #e0f2fe;
          box-shadow: inset 0 0 0 1px rgba(56, 189, 248, 0.55);
        }
        .swipe-hint {
          font-size: 10.5px;
          font-weight: 600;
          color: #64748b;
          display: flex;
          align-items: center;
          gap: 6px;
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
        .swipe-dot.active-roku {
          width: 16px;
          border-radius: 99px;
          background: #a855f7;
        }
        .swipe-dot.active-vizio {
          width: 16px;
          border-radius: 99px;
          background: #38bdf8;
        }

        /* Swipe Viewport & Track */
        .swipe-viewport {
          width: 100%;
          overflow: hidden;
          position: relative;
          touch-action: pan-y;
        }
        .swipe-track {
          display: flex;
          width: 200%;
          transition: transform 0.32s cubic-bezier(0.22, 1, 0.36, 1);
          will-change: transform;
        }
        .swipe-page {
          width: 50%;
          box-sizing: border-box;
          padding: 2px 2px 0;
        }

        /* Navigation & D-Pad Area */
        .nav-stage {
          display: flex;
          flex-direction: column;
          align-items: center;
          margin-bottom: clamp(8px, 1.2vh, 12px);
        }
        .nav-row-top, .nav-row-bottom {
          width: 100%;
          display: flex;
          justify-content: space-between;
          padding: 0 8px;
          box-sizing: border-box;
        }
        .nav-row-top {
          margin-bottom: -14px;
          z-index: 2;
        }
        .nav-row-bottom {
          margin-top: -14px;
          z-index: 2;
        }
        .corner-btn {
          min-width: clamp(62px, 17vw, 72px);
          height: clamp(36px, 4.8vh, 44px);
          padding: 0 8px;
          border-radius: 14px;
          border: 1px solid rgba(255, 255, 255, 0.09);
          background: linear-gradient(180deg, #232838 0%, #171a24 100%);
          color: #e2e8f0;
          font-size: clamp(10.5px, 2.8vw, 11.5px);
          font-weight: 600;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          box-shadow: 0 6px 14px rgba(0, 0, 0, 0.4);
          transition: transform 0.12s ease, border-color 0.15s ease;
        }
        .corner-btn:hover {
          border-color: rgba(168, 85, 247, 0.45);
        }
        .corner-btn.vizio-corner:hover {
          border-color: rgba(56, 189, 248, 0.45);
        }
        .corner-btn:active {
          transform: scale(0.93);
        }

        /* Circular Sculpted D-Pad */
        .dpad-ring {
          width: clamp(164px, min(46vw, 22.5vh), 206px);
          height: clamp(164px, min(46vw, 22.5vh), 206px);
          border-radius: 50%;
          background: radial-gradient(circle at 30% 25%, #262c3f 0%, #151925 65%, #0f121b 100%);
          border: 1.5px solid rgba(255, 255, 255, 0.1);
          box-shadow:
            0 14px 34px rgba(0, 0, 0, 0.65),
            inset 0 2px 4px rgba(255, 255, 255, 0.08);
          position: relative;
          display: grid;
          grid-template-columns: 1fr clamp(64px, min(18vw, 8.8vh), 80px) 1fr;
          grid-template-rows: 1fr clamp(64px, min(18vw, 8.8vh), 80px) 1fr;
          align-items: center;
          justify-items: center;
        }
        .dpad-ring.vizio-ring {
          background: radial-gradient(circle at 30% 25%, #1e2d3d 0%, #121b26 65%, #0c121a 100%);
          border-color: rgba(56, 189, 248, 0.18);
        }
        .dpad-dir {
          appearance: none;
          border: none;
          background: transparent;
          color: #cbd5e1;
          width: 100%;
          height: 100%;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: color 0.15s ease, transform 0.1s ease;
        }
        .dpad-dir:hover {
          color: #ffffff;
        }
        .dpad-dir:active {
          transform: scale(0.88);
          color: #a855f7;
        }
        .vizio-ring .dpad-dir:active {
          color: #38bdf8;
        }
        .dpad-up    { grid-column: 2; grid-row: 1; }
        .dpad-left  { grid-column: 1; grid-row: 2; }
        .dpad-right { grid-column: 3; grid-row: 2; }
        .dpad-down  { grid-column: 2; grid-row: 3; }

        .dpad-ok {
          grid-column: 2;
          grid-row: 2;
          width: clamp(64px, min(18vw, 8.8vh), 80px);
          height: clamp(64px, min(18vw, 8.8vh), 80px);
          border-radius: 50%;
          border: 1.5px solid rgba(168, 85, 247, 0.55);
          background: radial-gradient(circle at 35% 30%, #3b2854 0%, #221633 70%, #170f24 100%);
          color: #f3e8ff;
          font-size: clamp(12.5px, 3.4vw, 14px);
          font-weight: 800;
          letter-spacing: 0.06em;
          cursor: pointer;
          box-shadow:
            0 6px 18px rgba(0, 0, 0, 0.55),
            0 0 20px rgba(168, 85, 247, 0.22),
            inset 0 1px 2px rgba(255, 255, 255, 0.2);
          transition: all 0.12s ease;
        }
        .dpad-ok.vizio-ok {
          border-color: rgba(56, 189, 248, 0.6);
          background: radial-gradient(circle at 35% 30%, #1c3d52 0%, #102534 70%, #0b1924 100%);
          color: #e0f2fe;
          box-shadow:
            0 6px 18px rgba(0, 0, 0, 0.55),
            0 0 20px rgba(56, 189, 248, 0.22),
            inset 0 1px 2px rgba(255, 255, 255, 0.2);
        }
        .dpad-ok:active {
          transform: scale(0.92);
        }

        /* Roku Utility Row (Replay, Opts *, Keyboard, Headphones) + Transport Row */
        .utility-bar {
          display: grid;
          grid-template-columns: repeat(4, 1fr);
          gap: 6px;
          margin-bottom: 6px;
        }
        .transport-bar {
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          gap: 6px;
        }
        .transport-bar.vizio-util-bar {
          grid-template-columns: repeat(4, 1fr);
        }

        /* Native Device Keyboard Trigger & Live-Typing Dock */
        .nav-kb-btn {
          appearance: none;
          border: 1px solid rgba(168, 85, 247, 0.45);
          background: rgba(168, 85, 247, 0.16);
          color: #e9d5ff;
          padding: 5px 9px;
          border-radius: 10px;
          font-size: 11px;
          font-weight: 800;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 4px;
          transition: all 0.15s ease;
          white-space: nowrap;
        }
        .nav-kb-btn.target-vizio {
          border-color: rgba(56, 189, 248, 0.5);
          background: rgba(56, 189, 248, 0.16);
          color: #bae6fd;
        }
        .nav-kb-btn.kb-active,
        .transport-btn.kb-active {
          border-color: #c084fc;
          background: linear-gradient(135deg, rgba(168, 85, 247, 0.38), rgba(56, 189, 248, 0.28));
          color: #ffffff;
          box-shadow: 0 0 14px rgba(168, 85, 247, 0.45);
        }
        .keyboard-dock {
          display: none;
          flex-direction: column;
          gap: 7px;
          background: linear-gradient(155deg, rgba(24, 28, 44, 0.96), rgba(13, 16, 26, 0.98));
          border: 1px solid rgba(168, 85, 247, 0.48);
          border-radius: 16px;
          padding: 9px 10px;
          margin-bottom: 10px;
          box-shadow: 0 10px 26px rgba(0, 0, 0, 0.55);
        }
        .keyboard-dock.open {
          display: flex;
        }
        .keyboard-dock.target-vizio {
          border-color: rgba(56, 189, 248, 0.52);
        }
        .kb-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
        }
        .kb-target-pill {
          appearance: none;
          border: 1px solid rgba(168, 85, 247, 0.45);
          background: rgba(168, 85, 247, 0.18);
          color: #f3e8ff;
          border-radius: 99px;
          padding: 3px 9px;
          font-size: 10.5px;
          font-weight: 800;
          cursor: pointer;
        }
        .kb-target-pill.vizio {
          border-color: rgba(56, 189, 248, 0.5);
          background: rgba(56, 189, 248, 0.18);
          color: #e0f2fe;
        }
        .kb-close-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.14);
          background: rgba(255, 255, 255, 0.06);
          color: #cbd5e1;
          border-radius: 8px;
          padding: 3px 8px;
          font-size: 10.5px;
          font-weight: 700;
          cursor: pointer;
        }
        .kb-input-row {
          display: flex;
          align-items: center;
          gap: 6px;
        }
        .kb-input {
          flex: 1;
          min-width: 0;
          appearance: none;
          background: rgba(5, 8, 16, 0.9);
          border: 1px solid rgba(148, 163, 184, 0.35);
          border-radius: 11px;
          padding: 8px 11px;
          color: #f8fafc;
          font-size: 16px;
          font-weight: 600;
          outline: none;
          user-select: text;
          -webkit-user-select: text;
        }
        .kb-input:focus {
          border-color: #a855f7;
          box-shadow: 0 0 0 2px rgba(168, 85, 247, 0.28);
        }
        .keyboard-dock.target-vizio .kb-input:focus {
          border-color: #38bdf8;
          box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.28);
        }
        .kb-enter-btn {
          appearance: none;
          border: 1px solid rgba(168, 85, 247, 0.55);
          background: linear-gradient(135deg, #7c3aed, #2563eb);
          color: #ffffff;
          border-radius: 11px;
          padding: 8px 12px;
          font-size: 12px;
          font-weight: 800;
          cursor: pointer;
          white-space: nowrap;
        }
        .kb-actions-row {
          display: grid;
          grid-template-columns: repeat(4, 1fr);
          gap: 5px;
        }
        .kb-key-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.1);
          background: rgba(255, 255, 255, 0.06);
          color: #e2e8f0;
          border-radius: 9px;
          padding: 6px 4px;
          font-size: 10.5px;
          font-weight: 700;
          cursor: pointer;
          text-align: center;
          white-space: nowrap;
        }
        .kb-key-btn:active {
          transform: scale(0.94);
          background: rgba(168, 85, 247, 0.28);
        }
        .kb-status {
          font-size: 10.5px;
          font-weight: 600;
          color: #94a3b8;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .transport-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.08);
          background: rgba(255, 255, 255, 0.045);
          color: #e2e8f0;
          padding: clamp(7px, 1vh, 10px) 4px;
          border-radius: 13px;
          font-size: clamp(10.5px, 2.8vw, 11.5px);
          font-weight: 700;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          transition: all 0.15s ease;
        }
        .transport-btn:hover {
          background: rgba(255, 255, 255, 0.09);
        }
        .transport-btn:active {
          transform: scale(0.94);
        }

        /* Headphones Button States */
        .headphones-btn.connecting {
          border-color: rgba(168, 85, 247, 0.65);
          background: rgba(168, 85, 247, 0.18);
          color: #e9d5ff;
          animation: hp-pulse 1.2s infinite ease-in-out;
        }
        .headphones-btn.active {
          border-color: #a855f7;
          background: linear-gradient(135deg, rgba(168, 85, 247, 0.34), rgba(56, 189, 248, 0.24));
          color: #ffffff;
          box-shadow:
            0 0 18px rgba(168, 85, 247, 0.45),
            inset 0 0 0 1px rgba(255, 255, 255, 0.18);
        }
        .hp-live-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: #4ade80;
          box-shadow: 0 0 8px #4ade80;
          display: none;
          flex-shrink: 0;
        }
        .headphones-btn.active .hp-live-dot {
          display: inline-block;
        }
        @keyframes hp-pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.55; }
        }

        /* Quick Launch Streaming Apps Grid (With Real Channel Logos) */
        .apps-grid {
          display: grid;
          grid-template-columns: repeat(4, 1fr);
          gap: 6px;
          margin-bottom: 8px;
        }
        .apps-grid.vizio-modes-grid {
          grid-template-columns: repeat(2, 1fr);
          margin-top: 10px;
          margin-bottom: 0;
        }
        .app-logo-btn {
          appearance: none;
          background: rgba(255, 255, 255, 0.05);
          border-radius: 14px;
          padding: 3px;
          height: clamp(42px, 5.8vh, 52px);
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          overflow: hidden;
          box-shadow: 0 4px 10px rgba(0, 0, 0, 0.35);
          transition: transform 0.14s ease, filter 0.14s ease, box-shadow 0.14s ease;
        }
        .app-logo-btn img {
          width: 100%;
          height: 100%;
          object-fit: cover;
          border-radius: 12px;
        }
        .app-logo-btn:hover {
          filter: brightness(1.12);
          transform: translateY(-1px);
        }
        .app-logo-btn:active {
          transform: scale(0.93);
        }
        .app-logo-btn.active-app {
          box-shadow: 0 0 0 2px #ffffff, 0 0 16px rgba(168, 85, 247, 0.65);
        }

        .app-btn {
          appearance: none;
          border-radius: 13px;
          padding: 10px 6px;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
          text-align: center;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          transition: transform 0.14s ease, filter 0.14s ease, box-shadow 0.14s ease;
        }
        .app-btn:hover {
          filter: brightness(1.18);
        }
        .app-btn:active {
          transform: scale(0.94);
        }
        .app-btn.active-app {
          box-shadow: 0 0 0 2px #ffffff, 0 4px 14px rgba(0, 0, 0, 0.5);
        }

        .all-apps-select {
          width: 100%;
          appearance: none;
          background: rgba(255, 255, 255, 0.05);
          border: 1px solid rgba(255, 255, 255, 0.1);
          color: #cbd5e1;
          padding: 9px 12px;
          border-radius: 12px;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          outline: none;
        }
        .all-apps-select option {
          background: #111827;
          color: #f8fafc;
        }
        svg {
          width: 20px;
          height: 20px;
          fill: currentColor;
        }

        /* Apple Watch & Companion Widget Modal */
        .watch-pill-btn {
          appearance: none;
          border: 1px solid rgba(52, 211, 153, 0.45);
          background: rgba(16, 185, 129, 0.14);
          color: #6ee7b7;
          font-size: 10.5px;
          font-weight: 800;
          padding: 5px 9px;
          border-radius: 99px;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 4px;
          transition: all 0.15s ease;
        }
        .watch-pill-btn:hover {
          background: rgba(16, 185, 129, 0.24);
          border-color: rgba(52, 211, 153, 0.75);
        }
      </style>

      <div class="remote-shell mode-portrait" id="remoteShell">
        <!-- ZONE 1: HEADER (Room Tabs + OLED Display & TV Power) -->
        <div class="zone-header">
          <div class="room-tabs" id="roomTabs"></div>
          <div class="oled-panel">
            <div class="oled-info">
              <div class="app-thumb" id="appThumb"></div>
              <div class="oled-text">
                <div class="oled-room-title">
                  <span id="roomTitleText">Master Bedroom</span>
                  <span class="tv-badge" id="tvStateBadge">OFF</span>
                </div>
                <div class="oled-sub" id="oledSubText">Roku · Home Screen</div>
              </div>
            </div>
            <button class="power-btn" id="tvPowerBtn" title="Toggle Vizio TV Power">
              <svg viewBox="0 0 24 24"><path d="M13,3H11V13H13V3M17.83,5.17L16.41,6.59C18.05,7.91 19,9.9 19,12A7,7 0 0,1 12,19C8.13,19 5,15.87 5,12C5,9.91 5.95,7.91 7.58,6.58L6.17,5.17C4.23,6.82 3,9.26 3,12A9,9 0 0,0 12,21A9,9 0 0,0 21,12C21,9.26 19.77,6.82 17.83,5.17Z"/></svg>
            </button>
          </div>
        </div>

        <!-- ZONE 2: TV DECK (HDMI Inputs + Audio Volume) -->
        <div class="zone-tvdeck">
          <div class="section-header">
            <span id="inputDeckTitle">Vizio HDMI Input</span>
            <span id="currentInputLabel">HDMI</span>
          </div>
          <div class="input-bar" id="inputBar"></div>

          <div class="section-header">
            <span id="audioDeckTitle">Vizio TV Audio</span>
            <span id="volHeaderState">Volume</span>
          </div>
          <div class="volume-deck">
            <div class="vol-controls-row">
              <button class="vol-btn" id="volDownBtn">
                <svg viewBox="0 0 24 24"><path d="M19,13H5V11H19V13Z"/></svg> VOL
              </button>
              <button class="vol-btn" id="volMuteBtn">
                <svg viewBox="0 0 24 24"><path d="M12,4L9.91,6.09L12,8.18M4.27,3L3,4.27L7.73,9H3V15H7L12,20V13.27L16.25,17.53C15.58,18.04 14.83,18.46 14,18.7V20.77C15.38,20.45 16.63,19.82 17.68,18.96L19.73,21L21,19.73L12,10.73M19,12C19,12.94 18.8,13.82 18.46,14.64L19.97,16.15C20.62,14.91 21,13.5 21,12C21,7.72 18,4.14 14,3.23V5.29C16.89,6.15 19,8.83 19,12M16.5,12C16.5,10.23 15.5,8.71 14,7.97V10.18L16.45,12.63C16.5,12.43 16.5,12.21 16.5,12Z"/></svg>
                <span id="muteBtnLabel">MUTE</span>
              </button>
              <button class="vol-btn" id="volUpBtn">
                <svg viewBox="0 0 24 24"><path d="M19,13H13V19H11V13H5V11H11V5H13V11H19V13Z"/></svg> VOL
              </button>
            </div>
            <div class="vol-slider-row">
              <input type="range" min="0" max="70" value="0" class="vol-slider" id="volSlider" />
              <span class="vol-pct" id="volPctLabel">0%</span>
            </div>
          </div>
        </div>

        <!-- ZONE 3: SWIPEABLE NAVIGATION DECK (Roku D-Pad <-> Vizio D-Pad, or LG webOS D-Pad) -->
        <div class="zone-navdeck">
          <div class="nav-mode-bar">
            <div class="nav-mode-pills">
              <button class="nav-mode-pill" id="modeRokuBtn">Roku Nav</button>
              <button class="nav-mode-pill" id="modeVizioBtn">Vizio TV Nav</button>
              <button class="nav-mode-pill active-lg" id="modeLgBtn" style="display:none;">LG webOS Nav</button>
            </div>
            <button class="nav-kb-btn" id="navKeyboardBtn" title="Open device keyboard to type on TV">⌨️ Keys</button>
            <div class="swipe-hint" id="navSwipeHint">
              <span>Swipe</span>
              <div class="swipe-dots">
                <span class="swipe-dot" id="dotRoku"></span>
                <span class="swipe-dot" id="dotVizio"></span>
              </div>
            </div>
          </div>

          <!-- INLINE LIVE DEVICE KEYBOARD DOCK (Auto-targets Roku or Vizio TV) -->
          <div class="keyboard-dock" id="keyboardDock">
            <div class="kb-header">
              <button type="button" class="kb-target-pill roku" id="kbTargetPill" title="Tap to switch typing target between Roku and Vizio TV">🟣 Roku</button>
              <button type="button" class="kb-close-btn" id="kbCloseBtn">✕ Done</button>
            </div>
            <form class="kb-input-row" id="remoteKbForm" autocomplete="off">
              <input
                type="text"
                class="kb-input"
                id="remoteKbInput"
                placeholder="Type for Roku..."
                autocomplete="off"
                autocorrect="off"
                autocapitalize="none"
                spellcheck="false"
                enterkeyhint="send"
              />
              <button type="submit" class="kb-enter-btn" id="kbEnterBtn" title="Send Enter / Submit">↵ Go</button>
            </form>
            <div class="kb-actions-row">
              <button type="button" class="kb-key-btn" id="kbBackBtn">⌫ Back</button>
              <button type="button" class="kb-key-btn" id="kbSpaceBtn">␣ Space</button>
              <button type="button" class="kb-key-btn" id="kbSearchBtn">🔍 Search</button>
              <button type="button" class="kb-key-btn" id="kbClearBtn">Clear</button>
            </div>
            <div class="kb-status" id="remoteKbStatus">Live typing enabled — keys send directly to your TV</div>
          </div>

          <div class="swipe-viewport" id="swipeViewport">
            <div class="swipe-track" id="swipeTrack">

              <!-- PAGE 1: ROKU D-PAD, UTILITY ROW (REPLAY / * / HEADPHONES), & TRANSPORT -->
              <div class="swipe-page">
                <div class="nav-stage">
                  <div class="nav-row-top">
                    <button class="corner-btn" data-roku-cmd="back" title="Roku Back">
                      <svg viewBox="0 0 24 24"><path d="M20,11V13H8L13.5,18.5L12.08,19.92L4.16,12L12.08,4.08L13.5,5.5L8,11H20Z"/></svg> Back
                    </button>
                    <button class="corner-btn" data-roku-cmd="home" title="Roku Home">
                      <svg viewBox="0 0 24 24"><path d="M10,20V14H14V20H19V12H22L12,3L2,12H5V20H10Z"/></svg> Home
                    </button>
                  </div>

                  <div class="dpad-ring">
                    <button class="dpad-dir dpad-up" data-roku-cmd="up" title="Up">
                      <svg viewBox="0 0 24 24"><path d="M7.41,15.41L12,10.83L16.59,15.41L18,14L12,8L6,14L7.41,15.41Z"/></svg>
                    </button>
                    <button class="dpad-dir dpad-left" data-roku-cmd="left" title="Left">
                      <svg viewBox="0 0 24 24"><path d="M15.41,16.58L10.83,12L15.41,7.41L14,6L8,12L14,18L15.41,16.58Z"/></svg>
                    </button>
                    <button class="dpad-ok" data-roku-cmd="select" title="Roku OK">OK</button>
                    <button class="dpad-dir dpad-right" data-roku-cmd="right" title="Right">
                      <svg viewBox="0 0 24 24"><path d="M8.59,16.58L13.17,12L8.59,7.41L10,6L16,12L10,18L8.59,16.58Z"/></svg>
                    </button>
                    <button class="dpad-dir dpad-down" data-roku-cmd="down" title="Down">
                      <svg viewBox="0 0 24 24"><path d="M7.41,8.58L12,13.17L16.59,8.58L18,10L12,16L6,10L7.41,8.58Z"/></svg>
                    </button>
                  </div>
                </div>

                <!-- Roku Utility Row (Replay / * / Keyboard / Headphones) -->
                <div class="utility-bar" id="rokuUtilBar">
                  <button class="transport-btn" data-roku-cmd="replay" title="Instant Replay">
                    <svg viewBox="0 0 24 24"><path d="M12,5V1L7,6L12,11V7A6,6 0 0,1 18,13A6,6 0 0,1 12,19A6,6 0 0,1 6,13H4A8,8 0 0,0 12,21A8,8 0 0,0 20,13A8,8 0 0,0 12,5Z"/></svg>
                    <span>Replay</span>
                  </button>
                  <button class="transport-btn" data-roku-cmd="info" title="Options (*)">
                    <svg viewBox="0 0 24 24"><path d="M11,4H13V9.5L17.76,6.75L18.76,8.48L14,11.23L18.76,14L17.76,15.73L13,13V18.5H11V13L6.24,15.73L5.24,14L10,11.23L5.24,8.48L6.24,6.75L11,9.5V4Z"/></svg>
                    <span>Opts</span>
                  </button>
                  <button class="transport-btn" id="rokuKeyboardBtn" title="Pull up keyboard to type on Roku">
                    <svg viewBox="0 0 24 24"><path d="M19,10H17V8H19M19,13H17V11H19M16,10H14V8H16M16,13H14V11H16M16,17H8V15H16M7,10H5V8H7M7,13H5V11H7M8,11H10V13H8M8,8H10V10H8M11,11H13V13H11M11,8H13V10H11M20,5H4A2,2 0 0,0 2,7V17A2,2 0 0,0 4,19H20A2,2 0 0,0 22,17V7A2,2 0 0,0 20,5Z"/></svg>
                    <span>Keys</span>
                  </button>
                  <button class="transport-btn headphones-btn" id="rokuHeadphonesBtn" title="Toggle Roku Private Listening (Headphones)">
                    <span class="hp-live-dot"></span>
                    <svg viewBox="0 0 24 24"><path d="M12,1C7,1 3,5 3,10V17A3,3 0 0,0 6,20H9V12H5V10A7,7 0 0,1 12,3A7,7 0 0,1 19,10V12H15V20H18A3,3 0 0,0 21,17V10C21,5 17,1 12,1Z"/></svg>
                    <span id="headphonesBtnLabel">Audio</span>
                  </button>
                </div>

                <!-- LG webOS Utility Row (Exit / Menu / Keys / Info) -->
                <div class="utility-bar" id="lgUtilBar" style="display:none;">
                  <button class="transport-btn" data-webos-cmd="exit" title="Exit">
                    <svg viewBox="0 0 24 24"><path d="M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z"/></svg>
                    <span>Exit</span>
                  </button>
                  <button class="transport-btn" data-webos-cmd="menu" title="LG Settings / Menu">
                    <svg viewBox="0 0 24 24"><path d="M3,6H21V8H3V6M3,11H21V13H3V11M3,16H21V18H3V16Z"/></svg>
                    <span>Menu</span>
                  </button>
                  <button class="transport-btn" id="lgKeyboardBtn" title="Pull up keyboard to type on LG TV">
                    <svg viewBox="0 0 24 24"><path d="M19,10H17V8H19M19,13H17V11H19M16,10H14V8H16M16,13H14V11H16M16,17H8V15H16M7,10H5V8H7M7,13H5V11H7M8,11H10V13H8M8,8H10V10H8M11,11H13V13H11M11,8H13V10H11M20,5H4A2,2 0 0,0 2,7V17A2,2 0 0,0 4,19H20A2,2 0 0,0 22,17V7A2,2 0 0,0 20,5Z"/></svg>
                    <span>Keys</span>
                  </button>
                  <button class="transport-btn" data-webos-cmd="info" title="Display Info">
                    <svg viewBox="0 0 24 24"><path d="M11,9H13V7H11M12,20C7.59,20 4,16.41 4,12C4,7.59 7.59,4 12,4C16.41,4 20,7.59 20,12C20,16.41 16.41,20 12,20M12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12A10,10 0 0,0 12,2M11,17H13V11H11V17Z"/></svg>
                    <span>Info</span>
                  </button>
                </div>

                <div class="transport-bar">
                  <button class="transport-btn" data-roku-cmd="reverse" title="Rewind">
                    <svg viewBox="0 0 24 24"><path d="M11.5,12L20,18V6M11,18V6L2.5,12L11,18Z"/></svg>
                  </button>
                  <button class="transport-btn" data-roku-cmd="play" title="Play / Pause">
                    <svg viewBox="0 0 24 24"><path d="M3,5V19L11,12M13,19H16V5H13M18,5V19H21V5"/></svg>
                  </button>
                  <button class="transport-btn" data-roku-cmd="forward" title="Fast Forward">
                    <svg viewBox="0 0 24 24"><path d="M13,6V18L21.5,12M4,18L12.5,12L4,6V18Z"/></svg>
                  </button>
                </div>
              </div>

              <!-- PAGE 2: VIZIO TV D-PAD & SETTINGS -->
              <div class="swipe-page">
                <div class="nav-stage">
                  <div class="nav-row-top">
                    <button class="corner-btn vizio-corner" data-vizio-cmd="back" title="Vizio Back">
                      <svg viewBox="0 0 24 24"><path d="M20,11V13H8L13.5,18.5L12.08,19.92L4.16,12L12.08,4.08L13.5,5.5L8,11H20Z"/></svg> Back
                    </button>
                    <button class="corner-btn vizio-corner" data-vizio-cmd="menu" title="Vizio On-Screen TV Menu">
                      <svg viewBox="0 0 24 24"><path d="M3,6H21V8H3V6M3,11H21V13H3V11M3,16H21V18H3V16Z"/></svg> Menu
                    </button>
                  </div>

                  <div class="dpad-ring vizio-ring">
                    <button class="dpad-dir dpad-up" data-vizio-cmd="up" title="Vizio Up">
                      <svg viewBox="0 0 24 24"><path d="M7.41,15.41L12,10.83L16.59,15.41L18,14L12,8L6,14L7.41,15.41Z"/></svg>
                    </button>
                    <button class="dpad-dir dpad-left" data-vizio-cmd="left" title="Vizio Left">
                      <svg viewBox="0 0 24 24"><path d="M15.41,16.58L10.83,12L15.41,7.41L14,6L8,12L14,18L15.41,16.58Z"/></svg>
                    </button>
                    <button class="dpad-ok vizio-ok" data-vizio-cmd="select" title="Vizio OK / Select">TV OK</button>
                    <button class="dpad-dir dpad-right" data-vizio-cmd="right" title="Vizio Right">
                      <svg viewBox="0 0 24 24"><path d="M8.59,16.58L13.17,12L8.59,7.41L10,6L16,12L10,18L8.59,16.58Z"/></svg>
                    </button>
                    <button class="dpad-dir dpad-down" data-vizio-cmd="down" title="Vizio Down">
                      <svg viewBox="0 0 24 24"><path d="M7.41,8.58L12,13.17L16.59,8.58L18,10L12,16L6,10L7.41,8.58Z"/></svg>
                    </button>
                  </div>

                  <div class="nav-row-bottom">
                    <button class="corner-btn vizio-corner" data-vizio-cmd="exit" title="Exit Menu">
                      <svg viewBox="0 0 24 24"><path d="M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z"/></svg> Exit
                    </button>
                    <button class="corner-btn vizio-corner" data-vizio-cmd="smartcast" title="Vizio SmartCast Home">
                      <svg viewBox="0 0 24 24"><path d="M10,20V14H14V20H19V12H22L12,3L2,12H5V20H10Z"/></svg> SmartCast
                    </button>
                  </div>
                </div>

                <div class="transport-bar vizio-util-bar">
                  <button class="transport-btn" data-vizio-cmd="cc_toggle" title="Toggle Closed Captions">
                    CC
                  </button>
                  <button class="transport-btn" data-vizio-cmd="info" title="Display Info Banner">
                    Info
                  </button>
                  <button class="transport-btn" id="vizioKeyboardBtn" title="Pull up keyboard to type on Vizio TV">
                    ⌨️ Keys
                  </button>
                  <button class="transport-btn" data-vizio-cmd="input_next" title="Cycle Input">
                    Input
                  </button>
                </div>

                <div class="apps-grid vizio-modes-grid" id="vizioModesGrid"></div>
              </div>

            </div>
          </div>
        </div>

        <!-- ZONE 4: QUICK LAUNCH CHANNELS / APPS DECK -->
        <div class="zone-appsdeck">
          <div class="section-header">
            <span id="appsDeckTitle">Roku Quick Launch</span>
            <span id="activeAppBadge">Apps</span>
          </div>
          <div class="apps-grid" id="appsGrid"></div>
          <select class="all-apps-select" id="allAppsSelect">
            <option value="">Launch any installed app...</option>
          </select>
        </div>
      </div>
    `;

    this.shadowRoot.getElementById('tvPowerBtn').addEventListener('click', () => this._toggleTvPower());
    this.shadowRoot.getElementById('volDownBtn').addEventListener('click', () => this._tvVolumeStep(-1));
    this.shadowRoot.getElementById('volUpBtn').addEventListener('click', () => this._tvVolumeStep(1));
    this.shadowRoot.getElementById('volMuteBtn').addEventListener('click', () => this._tvToggleMute());
    this.shadowRoot.getElementById('rokuHeadphonesBtn').addEventListener('click', () => this._toggleHeadphones());

    // Track pointer/touch drag separately with a 200ms release fallback so iOS thumb drags neither snap back on polls nor drop commits.
    const slider = this.shadowRoot.getElementById('volSlider');
    const beginVolDrag = () => {
      if (this._volDragReleaseTimer) {
        clearTimeout(this._volDragReleaseTimer);
        this._volDragReleaseTimer = null;
      }
      this._volDragging = true;
      this._volDragRoom = this._activeRoom;
      this._volDragValue = null;
    };
    const scheduleVolDragEnd = () => {
      if (!this._volDragging) return;
      if (this._volDragReleaseTimer) clearTimeout(this._volDragReleaseTimer);
      this._volDragReleaseTimer = setTimeout(() => {
        this._volDragReleaseTimer = null;
        if (!this._volDragging) return;
        const pendingVal = this._volDragValue;
        const pendingRoom = this._volDragRoom || this._activeRoom;
        this._volDragging = false;
        this._volDragRoom = null;
        this._volDragValue = null;
        if (pendingVal !== null) {
          this._tvSetVolume(pendingVal, pendingRoom);
        } else {
          this._syncVolumeUI();
        }
      }, 200);
    };
    slider.addEventListener('pointerdown', beginVolDrag);
    slider.addEventListener('touchstart', beginVolDrag, { passive: true });
    slider.addEventListener('input', (e) => {
      if (this._volDragReleaseTimer) {
        clearTimeout(this._volDragReleaseTimer);
        this._volDragReleaseTimer = null;
      }
      const maxVol = this._maxVolumePct || 70;
      const val = Math.max(0, Math.min(maxVol, Math.round(Number(e.target.value))));
      this._volDragging = true;
      this._volDragRoom = this._volDragRoom || this._activeRoom;
      this._volDragValue = val;
      this.shadowRoot.getElementById('volPctLabel').textContent = `${val}%`;
      if (!this._getEffectiveTvMuted(this._volDragRoom)) {
        this.shadowRoot.getElementById('volHeaderState').textContent = `${val}%`;
      }
    });
    slider.addEventListener('change', (e) => {
      if (this._volDragReleaseTimer) {
        clearTimeout(this._volDragReleaseTimer);
        this._volDragReleaseTimer = null;
      }
      const roomKey = this._volDragRoom || this._activeRoom;
      this._volDragging = false;
      this._volDragRoom = null;
      this._volDragValue = null;
      this._tvSetVolume(e.target.value, roomKey);
    });
    slider.addEventListener('pointerup', scheduleVolDragEnd);
    slider.addEventListener('pointercancel', scheduleVolDragEnd);
    slider.addEventListener('touchend', scheduleVolDragEnd, { passive: true });
    slider.addEventListener('touchcancel', scheduleVolDragEnd, { passive: true });
    slider.addEventListener('blur', scheduleVolDragEnd);

    this.shadowRoot.getElementById('modeRokuBtn').addEventListener('click', () => this._setNavMode('roku'));
    this.shadowRoot.getElementById('modeVizioBtn').addEventListener('click', () => this._setNavMode('vizio'));

    // Native Keyboard trigger & live typing listeners
    this.shadowRoot.getElementById('navKeyboardBtn').addEventListener('click', () => this._openOrToggleKeyboard(null));
    this.shadowRoot.getElementById('rokuKeyboardBtn').addEventListener('click', () => this._openOrToggleKeyboard('roku'));
    this.shadowRoot.getElementById('lgKeyboardBtn').addEventListener('click', () => this._openOrToggleKeyboard('webos'));
    this.shadowRoot.getElementById('vizioKeyboardBtn').addEventListener('click', () => this._openOrToggleKeyboard('vizio'));
    this.shadowRoot.getElementById('kbCloseBtn').addEventListener('click', () => this._closeKeyboard());
    this.shadowRoot.getElementById('kbTargetPill').addEventListener('click', () => {
      if (this._isWebosRoom(this._activeRoom)) return;
      const nextTgt = this._getKeyboardTarget() === 'roku' ? 'vizio' : 'roku';
      this._kbTargetOverride = nextTgt;
      this._updateKeyboardUI();
      const inputEl = this.shadowRoot.getElementById('remoteKbInput');
      if (inputEl) inputEl.focus({ preventScroll: false });
      const rm = this._rooms[this._activeRoom];
      this._setKeyboardStatus(`Switched target → ${rm ? rm.shortName : ''} ${nextTgt === 'vizio' ? 'Vizio TV' : 'Roku'}`);
    });

    const kbInput = this.shadowRoot.getElementById('remoteKbInput');
    kbInput.addEventListener('input', (e) => this._handleKeyboardInput(e));
    kbInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this._closeKeyboard();
      }
    });
    this.shadowRoot.getElementById('remoteKbForm').addEventListener('submit', (e) => {
      e.preventDefault();
      this._enqueueRemoteType({ key: 'Enter' });
    });
    this.shadowRoot.getElementById('kbBackBtn').addEventListener('click', () => {
      this._enqueueRemoteType({ key: 'Backspace' });
      const clean = (kbInput.value || '').replace(/\u200B/g, '');
      kbInput.value = this._kbSentinel + clean.slice(0, -1);
      this._kbPrevVal = kbInput.value;
      kbInput.focus({ preventScroll: false });
    });
    this.shadowRoot.getElementById('kbSpaceBtn').addEventListener('click', () => {
      this._enqueueRemoteType({ text: ' ' });
      const clean = (kbInput.value || '').replace(/\u200B/g, '');
      kbInput.value = this._kbSentinel + clean + ' ';
      this._kbPrevVal = kbInput.value;
      kbInput.focus({ preventScroll: false });
    });
    this.shadowRoot.getElementById('kbSearchBtn').addEventListener('click', () => {
      const tgt = this._getKeyboardTarget();
      this._enqueueRemoteType({ key: tgt === 'vizio' ? 'Select' : 'Search' });
      kbInput.focus({ preventScroll: false });
    });
    this.shadowRoot.getElementById('kbClearBtn').addEventListener('click', () => {
      const clean = (kbInput.value || '').replace(/\u200B/g, '');
      const count = Math.max(1, clean.length);
      for (let i = 0; i < count; i++) {
        this._enqueueRemoteType({ key: 'Backspace' });
      }
      kbInput.value = this._kbSentinel;
      this._kbPrevVal = this._kbSentinel;
      kbInput.focus({ preventScroll: false });
    });

    this.shadowRoot.querySelectorAll('[data-roku-cmd]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cmd = btn.getAttribute('data-roku-cmd');
        if (this._isWebosRoom(this._activeRoom)) {
          this._sendWebosCommand(cmd);
        } else {
          this._sendRokuCommand(cmd);
        }
      });
    });

    this.shadowRoot.querySelectorAll('[data-webos-cmd]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._sendWebosCommand(btn.getAttribute('data-webos-cmd'));
      });
    });

    this.shadowRoot.querySelectorAll('[data-vizio-cmd]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this._sendVizioCommand(btn.getAttribute('data-vizio-cmd'));
      });
    });

    const allAppsSelect = this.shadowRoot.getElementById('allAppsSelect');
    allAppsSelect.addEventListener('change', (e) => {
      if (e.target.value) {
        if (this._isWebosRoom(this._activeRoom)) {
          this._launchWebosApp(e.target.value);
        } else {
          this._launchRokuApp(e.target.value);
        }
        e.target.value = '';
      }
    });

    // Horizontal swipe gesture (1.2x horizontal bias over vertical) toggles between Roku and Vizio D-Pad pages.
    const viewport = this.shadowRoot.getElementById('swipeViewport');
    let startX = null;
    let startY = null;

    viewport.addEventListener('touchstart', (e) => {
      if (e.touches.length === 1) {
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
      }
    }, { passive: true });

    viewport.addEventListener('touchend', (e) => {
      if (startX === null || e.changedTouches.length === 0) return;
      const dx = e.changedTouches[0].clientX - startX;
      const dy = e.changedTouches[0].clientY - startY;
      if (Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        if (dx < 0) {
          this._setNavMode('vizio');
        } else {
          this._setNavMode('roku');
        }
      }
      startX = null;
      startY = null;
    }, { passive: true });

    viewport.addEventListener('mousedown', (e) => {
      startX = e.clientX;
      startY = e.clientY;
    });
    viewport.addEventListener('mouseup', (e) => {
      if (startX === null) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        if (dx < 0) {
          this._setNavMode('vizio');
        } else {
          this._setNavMode('roku');
        }
      }
      startX = null;
      startY = null;
    });
  }

  // === Reactive UI Renderer ===

  // Reconciles room tabs, OLED header, input pills, volume deck, swipeable D-Pad state, and Roku/webOS app grids.
  _updateUI() {
    if (!this._hass || !this._initialized) return;
    if (!this._rooms || !this._rooms.basement || this._rooms.basement.platform !== 'webos') {
      this._rooms = this._buildDefaultRooms();
    }
    if (!Array.isArray(this._webosAppCatalog) || !this._webosAppCatalog.length) {
      this._webosAppCatalog = this._buildWebosAppCatalog();
    }
    if (
      !this.shadowRoot.getElementById('inputDeckTitle') ||
      !this.shadowRoot.getElementById('audioDeckTitle') ||
      !this.shadowRoot.getElementById('modeLgBtn') ||
      !this.shadowRoot.getElementById('lgUtilBar')
    ) {
      this._renderSkeleton();
    }
    this._updateLayoutMode();

    const roomKey = this._activeRoom;
    const activeRoomObj = this._rooms[roomKey];
    const isWebos = this._isWebosRoom(roomKey);
    const tvStateObj = this._hass.states[activeRoomObj.tvEntity];
    const rokuStateObj = activeRoomObj.rokuEntity ? this._hass.states[activeRoomObj.rokuEntity] : null;
    const hpSensorObj = activeRoomObj.headphonesSensor && this._hass.states[activeRoomObj.headphonesSensor];

    const isLocalStreaming = !isWebos && this._headphonesState === 'streaming' && this._headphonesRoom === roomKey;
    const isLocalConnecting = !isWebos && this._headphonesState === 'connecting' && this._headphonesRoom === roomKey;
    const isSensorHeadphonesOn = !isWebos && Boolean(hpSensorObj && hpSensorObj.state === 'on');
    const isHeadphonesActive = isLocalStreaming || isSensorHeadphonesOn;

    // 1. Render Room Tabs
    const roomTabsEl = this.shadowRoot.getElementById('roomTabs');
    roomTabsEl.innerHTML = '';
    for (const key of Object.keys(this._rooms)) {
      const r = this._rooms[key];
      const isRoomTvOn = this._getEffectiveTvState(key) === 'on';
      const btn = document.createElement('button');
      btn.className = `room-tab ${key === roomKey ? 'active' : ''}`;
      btn.innerHTML = `<span class="status-dot ${isRoomTvOn ? 'on' : ''}"></span><span>${r.shortName}</span>`;
      btn.addEventListener('click', () => this._selectRoom(key));
      roomTabsEl.appendChild(btn);
    }

    // 2. Render OLED Status Panel
    const isTvOn = this._getEffectiveTvState(roomKey) === 'on';
    const tvSource = this._getEffectiveTvSource(roomKey);
    const hdmiMap = this._getHdmiDisplayNames(roomKey);
    const prettySource = hdmiMap[tvSource] && hdmiMap[tvSource] !== tvSource ? `${hdmiMap[tvSource]} (${tvSource})` : tvSource;

    const rawRokuApp = isWebos
      ? ((tvStateObj && tvStateObj.attributes && tvStateObj.attributes.source) || 'Home')
      : ((rokuStateObj && rokuStateObj.attributes && (rokuStateObj.attributes.app_name || rokuStateObj.attributes.source)) || 'Home');
    const rokuAppId = rokuStateObj && rokuStateObj.attributes && String(rokuStateObj.attributes.app_id || '');
    const isRokuHomeOrMenu =
      rawRokuApp === 'Roku Dynamic Menu' ||
      rawRokuApp === 'Home' ||
      rawRokuApp === 'Backdrops' ||
      rokuAppId === '562859';

    const cleanRokuApp = isRokuHomeOrMenu ? 'Home Screen' : rawRokuApp;
    const rokuPic = !isWebos && !isRokuHomeOrMenu && rokuStateObj && rokuStateObj.attributes && rokuStateObj.attributes.entity_picture;
    const lgPic = isWebos && isTvOn && tvStateObj && tvStateObj.attributes && tvStateObj.attributes.entity_picture;

    this.shadowRoot.getElementById('roomTitleText').textContent = activeRoomObj.name;
    const badgeEl = this.shadowRoot.getElementById('tvStateBadge');
    badgeEl.textContent = isTvOn ? `ON · ${hdmiMap[tvSource] || tvSource || 'LG'}` : 'TV OFF';
    badgeEl.className = `tv-badge ${isTvOn ? 'on' : ''}`;

    const navMode = this._getEffectiveNavMode(roomKey);
    const subEl = this.shadowRoot.getElementById('oledSubText');
    if (isWebos) {
      subEl.textContent = isTvOn ? `LG webOS · ${tvSource || 'Active'}` : 'LG webOS · Standby (Wake-on-LAN)';
      subEl.className = 'oled-sub';
    } else if (isLocalStreaming) {
      subEl.textContent = `🎧 Private Listening · ${cleanRokuApp}`;
      subEl.className = 'oled-sub pl-active';
    } else if (isLocalConnecting) {
      subEl.textContent = `🎧 Connecting Audio · ${cleanRokuApp}...`;
      subEl.className = 'oled-sub pl-active';
    } else if (navMode === 'vizio') {
      subEl.textContent = `Vizio Control · Input: ${hdmiMap[tvSource] || tvSource}`;
      subEl.className = 'oled-sub';
    } else {
      subEl.textContent = `Roku · ${cleanRokuApp}`;
      subEl.className = 'oled-sub';
    }

    const powerBtn = this.shadowRoot.getElementById('tvPowerBtn');
    powerBtn.className = `power-btn ${isTvOn ? 'on' : ''}`;
    powerBtn.title = isWebos ? 'Toggle LG webOS TV Power' : 'Toggle Vizio TV Power';

    const thumbEl = this.shadowRoot.getElementById('appThumb');
    if (isWebos) {
      thumbEl.className = 'app-thumb lg-thumb';
      thumbEl.innerHTML = lgPic ? `<img src="${lgPic}" alt="${tvSource}" />` : `<span class="lg-emblem">LG</span>`;
    } else if (navMode === 'vizio') {
      thumbEl.className = 'app-thumb vizio-thumb';
      thumbEl.innerHTML = `<span class="vizio-emblem">VIZIO</span>`;
    } else if (rokuPic) {
      thumbEl.className = 'app-thumb';
      thumbEl.innerHTML = `<img src="${rokuPic}" alt="${cleanRokuApp}" />`;
    } else {
      thumbEl.className = 'app-thumb';
      thumbEl.innerHTML = `<span class="roku-emblem">ROKU</span>`;
    }

    // 2b. Update Headphones Button State (Roku rooms only)
    const hpBtn = this.shadowRoot.getElementById('rokuHeadphonesBtn');
    const hpLabel = this.shadowRoot.getElementById('headphonesBtnLabel');
    if (isLocalConnecting) {
      hpBtn.className = 'transport-btn headphones-btn connecting';
      hpLabel.textContent = 'Linking';
    } else if (isHeadphonesActive) {
      hpBtn.className = 'transport-btn headphones-btn active';
      hpLabel.textContent = 'Live';
    } else {
      hpBtn.className = 'transport-btn headphones-btn';
      hpLabel.textContent = 'Audio';
    }

    // 3. Render TV Input Bar (Vizio HDMI ports OR LG single input + Home)
    this.shadowRoot.getElementById('inputDeckTitle').textContent = isWebos ? 'LG Input' : 'Vizio HDMI Input';
    this.shadowRoot.getElementById('audioDeckTitle').textContent = isWebos ? 'LG TV Audio' : 'Vizio TV Audio';
    this.shadowRoot.getElementById('currentInputLabel').textContent = isTvOn ? `Active: ${prettySource || 'Home'}` : 'TV Standby';
    const inputBarEl = this.shadowRoot.getElementById('inputBar');
    inputBarEl.innerHTML = '';

    if (isWebos) {
      const singleInput = this._getWebosSingleInput(roomKey);
      inputBarEl.style.gridTemplateColumns = '1fr 1fr';

      const hdmiBtn = document.createElement('button');
      const isHdmiSelected = isTvOn && String(tvSource || '').toLowerCase() === singleInput.toLowerCase();
      hdmiBtn.className = `input-pill ${isHdmiSelected ? 'active' : ''}`;
      hdmiBtn.innerHTML = `
        <span class="input-pill-name">${singleInput}</span>
        <span class="input-pill-port">TV Input</span>
      `;
      hdmiBtn.addEventListener('click', () => this._launchWebosApp(singleInput));
      inputBarEl.appendChild(hdmiBtn);

      const homeBtn = document.createElement('button');
      homeBtn.className = 'input-pill';
      homeBtn.innerHTML = `
        <span class="input-pill-name">LG Home</span>
        <span class="input-pill-port">webOS</span>
      `;
      homeBtn.addEventListener('click', () => this._sendWebosCommand('home'));
      inputBarEl.appendChild(homeBtn);
    } else {
      const visiblePorts = this._getVisibleHdmiPorts(roomKey);
      inputBarEl.style.gridTemplateColumns = `repeat(${Math.max(1, visiblePorts.length)}, 1fr)`;
      for (const port of visiblePorts) {
        const customLabel = hdmiMap[port] || port;
        const btn = document.createElement('button');
        const isSelected = isTvOn && (tvSource === port || tvSource === customLabel);
        btn.className = `input-pill ${isSelected ? 'active' : ''}`;
        btn.innerHTML = `
          <span class="input-pill-name">${customLabel}</span>
          <span class="input-pill-port">${port}</span>
        `;
        btn.addEventListener('click', () => this._tvSelectInput(port));
        inputBarEl.appendChild(btn);
      }
    }

    // 4. Render Volume Deck (respects active drag & optimistic volume lock)
    this._syncVolumeUI();

    // 5. Update Swipeable Navigation Track & Mode Switcher
    const trackEl = this.shadowRoot.getElementById('swipeTrack');
    trackEl.style.transform = navMode === 'vizio' ? 'translateX(-50%)' : 'translateX(0%)';

    const modeRokuBtn = this.shadowRoot.getElementById('modeRokuBtn');
    const modeVizioBtn = this.shadowRoot.getElementById('modeVizioBtn');
    const modeLgBtn = this.shadowRoot.getElementById('modeLgBtn');
    const swipeHint = this.shadowRoot.getElementById('navSwipeHint');
    const rokuUtilBar = this.shadowRoot.getElementById('rokuUtilBar');
    const lgUtilBar = this.shadowRoot.getElementById('lgUtilBar');

    modeRokuBtn.style.display = isWebos ? 'none' : '';
    modeVizioBtn.style.display = isWebos ? 'none' : '';
    modeLgBtn.style.display = isWebos ? '' : 'none';
    if (swipeHint) swipeHint.style.display = isWebos ? 'none' : '';
    if (rokuUtilBar) rokuUtilBar.style.display = isWebos ? 'none' : '';
    if (lgUtilBar) lgUtilBar.style.display = isWebos ? '' : 'none';

    modeRokuBtn.className = `nav-mode-pill ${navMode === 'roku' ? 'active-roku' : ''}`;
    modeVizioBtn.className = `nav-mode-pill ${navMode === 'vizio' ? 'active-vizio' : ''}`;

    const dotRoku = this.shadowRoot.getElementById('dotRoku');
    const dotVizio = this.shadowRoot.getElementById('dotVizio');
    dotRoku.className = `swipe-dot ${navMode === 'roku' ? 'active-roku' : ''}`;
    dotVizio.className = `swipe-dot ${navMode === 'vizio' ? 'active-vizio' : ''}`;

    // 5b. Keep Keyboard Dock target badge synced with active room/mode without disturbing focus
    this._updateKeyboardUI();

    // 6. Render Quick Launch Apps Grid (LG webOS apps OR Roku installed channels)
    this.shadowRoot.getElementById('appsDeckTitle').textContent = isWebos ? 'LG webOS Quick Launch' : 'Roku Quick Launch';
    this.shadowRoot.getElementById('activeAppBadge').textContent = isWebos ? (isTvOn ? (tvSource || 'webOS') : 'Apps') : cleanRokuApp;

    const appsGridEl = this.shadowRoot.getElementById('appsGrid');
    const allAppsSelect = this.shadowRoot.getElementById('allAppsSelect');
    appsGridEl.innerHTML = '';

    if (isWebos) {
      const lgSources = (tvStateObj && tvStateObj.attributes && Array.isArray(tvStateObj.attributes.source_list))
        ? tvStateObj.attributes.source_list
        : [];
      const nonHdmiSources = lgSources.filter((s) => !/hdmi/i.test(String(s)) && !/^av$/i.test(String(s)) && !/^component/i.test(String(s)));
      const matchedCatalog = [];
      const usedSources = new Set();

      for (const app of this._webosAppCatalog) {
        const hit = nonHdmiSources.find((src) =>
          app.aliases.some((al) => src.toLowerCase() === al.toLowerCase() || src.toLowerCase().includes(al.toLowerCase()))
        );
        if (hit) {
          usedSources.add(hit);
          matchedCatalog.push({ ...app, launchSource: hit });
        } else if (nonHdmiSources.length === 0) {
          // TV is off / source_list empty — still display core streaming apps so user can launch directly
          matchedCatalog.push({ ...app, launchSource: app.aliases[0] });
        }
      }

      const shownLgApps = matchedCatalog.slice(0, 12);
      for (const app of shownLgApps) {
        const btn = document.createElement('button');
        const isCurrent = isTvOn && String(tvSource || '').toLowerCase() === String(app.launchSource || '').toLowerCase();
        btn.className = `app-logo-btn ${isCurrent ? 'active-app' : ''}`;
        btn.style.border = `1px solid ${app.border}`;
        btn.title = app.label;
        btn.innerHTML = `<img src="${app.icon}" alt="${app.label}" loading="lazy" />`;
        btn.addEventListener('click', () => this._launchWebosApp(app.launchSource, app.appId));
        appsGridEl.appendChild(btn);
      }

      const extraLgSources = nonHdmiSources.filter((s) => !usedSources.has(s));
      if (extraLgSources.length > 0) {
        allAppsSelect.style.display = 'block';
        allAppsSelect.innerHTML = `<option value="">More Basement LG Apps (+${extraLgSources.length})...</option>`;
        for (const src of extraLgSources) {
          const opt = document.createElement('option');
          opt.value = src;
          opt.textContent = src;
          allAppsSelect.appendChild(opt);
        }
      } else {
        allAppsSelect.style.display = 'none';
      }
    } else {
      const liveApps = this._liveRokuApps[roomKey];
      const haSources = (rokuStateObj && rokuStateObj.attributes && rokuStateObj.attributes.source_list) || [];
      const activeSources = Array.isArray(liveApps) && liveApps.length > 0
        ? liveApps.map((a) => a.name)
        : haSources.filter((s) => s !== 'Home');
      const installedSet = new Set(activeSources);

      const visibleCatalogApps = installedSet.size > 0
        ? this._channelCatalog.filter((app) => installedSet.has(app.source))
        : this._channelCatalog;

      // Also include any newly installed Roku channels not in _channelCatalog
      const catalogSources = new Set(this._channelCatalog.map((a) => a.source));
      const extraLiveApps = Array.isArray(liveApps)
        ? liveApps
            .filter((a) => !catalogSources.has(a.name))
            .map((a) => ({
              label: a.name,
              source: a.name,
              appId: a.id,
              icon: this._apiUrl('icon', { ip: activeRoomObj.rokuIp, id: a.id }, { nocache: false }),
              border: 'rgba(168, 85, 247, 0.4)'
            }))
        : [];

      const allGridApps = [...visibleCatalogApps, ...extraLiveApps];
      const maxGridSlots = 16;
      const shownGridApps = allGridApps.slice(0, maxGridSlots);
      const shownSourceSet = new Set(shownGridApps.map((a) => a.source));
      const overflowSources = activeSources.filter((s) => !shownSourceSet.has(s));

      for (const app of shownGridApps) {
        const btn = document.createElement('button');
        const isCurrent = !isRokuHomeOrMenu && (rawRokuApp === app.source || rawRokuApp === app.label);
        btn.className = `app-logo-btn ${isCurrent ? 'active-app' : ''}`;
        btn.style.border = `1px solid ${app.border}`;
        btn.title = app.label;
        btn.innerHTML = `<img src="${app.icon}" alt="${app.label}" loading="lazy" />`;
        btn.addEventListener('click', () => this._launchRokuApp(app.source, app.appId || null));
        appsGridEl.appendChild(btn);
      }

      if (overflowSources.length > 0) {
        allAppsSelect.style.display = 'block';
        allAppsSelect.innerHTML = `<option value="">More ${activeRoomObj.shortName} Channels (+${overflowSources.length})...</option>`;
        for (const src of overflowSources) {
          const opt = document.createElement('option');
          opt.value = src;
          opt.textContent = src;
          allAppsSelect.appendChild(opt);
        }
      } else {
        allAppsSelect.style.display = 'none';
      }
    }

    // 7. Render Vizio SmartCast & Modes Grid (Page 2)
    const vizioGridEl = this.shadowRoot.getElementById('vizioModesGrid');
    vizioGridEl.innerHTML = '';
    for (const vm of this._vizioSmartInputs) {
      const btn = document.createElement('button');
      const isCurrent = isTvOn && (tvSource === vm.source || (vm.cmd === 'smartcast' && (tvSource === 'SMARTCAST' || tvSource === 'Cast')));
      btn.className = `app-btn ${isCurrent ? 'active-app' : ''}`;
      btn.style.background = vm.bg;
      btn.style.color = vm.color;
      btn.style.border = `1px solid ${vm.border}`;
      btn.textContent = vm.label;
      btn.addEventListener('click', () => {
        if (vm.cmd) {
          this._sendVizioCommand(vm.cmd);
        } else if (vm.source) {
          this._tvSelectInput(vm.source);
        }
      });
      vizioGridEl.appendChild(btn);
    }
  }

  getCardSize() {
    return 9;
  }
}

// === Card Registration & Hot-Upgrade Hook ===

const MEDIA_REMOTE_VER = 50;
window.HubCore.registerCard(
  'unified-media-remote',
  UnifiedMediaRemote,
  MEDIA_REMOTE_VER,
  {
    name: 'Unified Vizio + Roku + LG Room Remote',
    description: 'Custom-designed room-switching Vizio + Roku + LG webOS TV remote control.',
  },
  (el) => {
    if ((el._mediaRemoteVersion || 0) < MEDIA_REMOTE_VER) {
      el._maxVolumePct = 70;
      el._rooms = el._buildDefaultRooms();
      el._webosAppCatalog = el._buildWebosAppCatalog();
      el._channelCatalog = el._buildChannelCatalog();
      el._kbOpen = false;
      el._kbTargetOverride = null;
      el._kbSentinel = '\u200B';
      el._kbPrevVal = '\u200B';
      el._kbQueue = Promise.resolve();
      el._roomSelectLockUntil = 0;
      el._lastKnownVolume = el._lastKnownVolume || {};
      el._liveVizioAudio = el._liveVizioAudio || {};
      el._liveVizioAudioTs = el._liveVizioAudioTs || {};
      el._fetchingLiveVizioAudio = el._fetchingLiveVizioAudio || {};
      el._refreshTimers = el._refreshTimers || {};
      el._volDragging = false;
      el._volDragRoom = null;
      el._volDragValue = null;
      el._volDragReleaseTimer = null;
      el._volCommitTimers = el._volCommitTimers || {};
      el._volExpireTimers = el._volExpireTimers || {};
      el._volReqSeq = el._volReqSeq || {};
      el._volStepQueues = el._volStepQueues || {};
      el._volStepPending = el._volStepPending || {};
      el._initialized = false;
      el._lastSignature = '';
      el._renderSkeleton();
      el._initialized = true;
      el._mediaRemoteVersion = MEDIA_REMOTE_VER;
      if (el._hass) {
        el._updateUI();
        void el._fetchLiveVizioAudio(null, true);
      }
    }
  }
);
