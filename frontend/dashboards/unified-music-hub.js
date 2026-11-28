/**
 * Unified Music Hub (custom:unified-music-hub)
 *
 * Whole-home Spotify & YouTube Music controller for Google Cast speaker groups,
 * individual room speakers/displays, and Music Assistant synced playlists.
 *
 * Key capabilities:
 * - Service toggle (Spotify / YouTube) with persistent Clean (explicit-free) and Shuffle modes
 * - Dynamic Google Home Cast group/speaker auto-discovery and live membership syncing
 * - Ad-hoc multi-speaker selection with debounced seamless playback transfer (`transfer_cast`)
 * - Smoothed 1Hz playback progress/seek bar with wall-clock anti-jitter after start/seek
 * - Group-averaged master volume + per-room mixer drawer with hold-to-repeat +/- buttons
 * - Music Assistant library, swipeable/expandable Favorites, Curated Quick Vibes, and a
 *   `<hub-modal>` search portal with CSS marquee scrolling for overflowing titles
 */
class UnifiedMusicHub extends (window.HubCardBase || HTMLElement) {
  // === Constructor & Default Cast Target / Playlist Catalogs ===

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._hass = null;
    this._config = {};
    this._initialized = false;
    this._musicHubVersion = 54;
    this._optimisticVolumes = {};
    this._liveGroupMembers = {};
    this._hasAutoSelectedTarget = false;
    this._lastSignature = '';

    this._activeService = 'spotify'; // 'spotify' | 'youtube'
    this._activeTargetId = 'whole_house';
    this._lastGroupId = 'whole_house';
    this._selectedSpeakers = null; // null = use _activeTargetId; string[] = explicit multi-selected speaker entity_ids
    this._switchTimer = null;
    this._isTransferring = false;
    this._showRoomsDrawer = false;
    this._favExpanded = null; // null = auto (Grid on desktop/wide, Swipe on phone)
    this._isDesktopWide = false;

    let savedClean = true;
    try {
      const raw = window.localStorage.getItem('unified_music_hide_explicit');
      if (raw !== null) savedClean = raw !== '0';
    } catch (e) {}
    this._hideExplicit = savedClean; // Exclude explicit songs by default

    let savedShuffle = true;
    try {
      const rawShuf = window.localStorage.getItem('unified_music_shuffle');
      if (rawShuf !== null) savedShuffle = rawShuf !== '0';
    } catch (e) {}
    this._shuffleEnabled = savedShuffle; // Shuffle enabled by default

    // Search Pop-Up Modal State
    this._searchModalOpen = false;
    this._searchQuery = '';
    this._searchResults = [];
    this._isSearching = false;

    // Live Track Metadata & Favorites State
    this._serverActiveTracks = {}; // entityId -> { title, artist, thumb, playlist_name }
    this._lastPlayedMeta = {}; // targetId -> { title, artist, thumb, playlistName, service, expires }
    this._favorites = [];
    this._maPlaylists = [];
    this._maConnected = false;
    this._maLibExpanded = null; // null = auto (Grid on desktop/wide, Swipe on phone)
    this._pollTimer = null;

    this._layoutCleanup = null;
    this._resizeObserver = null;
    this._boundUpdateLayout = () => this._updateLayoutMode();

    this._targets = this._buildDefaultTargets();

    this._curatedPlaylists = {
      spotify: [
        { title: "Today's Top Hits", subtitle: 'Pop & Chart Toppers', query: 'Top Pop Hits 2026', isPlaylist: true, gradient: 'linear-gradient(135deg, #1db954 0%, #0f5e2c 100%)', tag: 'TOP 50' },
        { title: 'Taylor Swift', subtitle: 'All Eras & Greatest Hits', query: 'Taylor Swift', isPlaylist: true, gradient: 'linear-gradient(135deg, #a855f7 0%, #4c1d95 100%)', tag: 'TAYLOR' },
        { title: 'Disney Hits', subtitle: 'Classic & Modern Disney', query: 'Disney Hits', isPlaylist: true, gradient: 'linear-gradient(135deg, #3b82f6 0%, #1e3a8a 100%)', tag: 'DISNEY' },
        { title: '90s & 2000s Throwbacks', subtitle: 'Classic Hits & Nostalgia', query: '2000s Throwback Pop Hits', isPlaylist: true, gradient: 'linear-gradient(135deg, #ec4899 0%, #831843 100%)', tag: 'RETRO' },
        { title: 'Chill Lo-Fi Beats', subtitle: 'Relaxing Instrumental', query: 'Chill Lo-Fi Study Beats', isPlaylist: true, gradient: 'linear-gradient(135deg, #6366f1 0%, #312e81 100%)', tag: 'CHILL' },
        { title: 'Classic Rock Anthems', subtitle: 'Legends of Rock', query: 'Classic Rock Anthems', isPlaylist: true, gradient: 'linear-gradient(135deg, #f59e0b 0%, #78350f 100%)', tag: 'ROCK' },
        { title: 'Coffeehouse Acoustic', subtitle: 'Warm Unplugged Vibes', query: 'Acoustic Coffeehouse Hits', isPlaylist: true, gradient: 'linear-gradient(135deg, #14b8a6 0%, #115e59 100%)', tag: 'ACOUSTIC' },
        { title: 'Family & Kids Party', subtitle: 'Upbeat Sing-Alongs', query: 'Kids Party Family Hits', isPlaylist: true, gradient: 'linear-gradient(135deg, #38bdf8 0%, #0369a1 100%)', tag: 'FAMILY' }
      ],
      youtube: [
        { title: 'Taylor Swift Hits', subtitle: 'All Eras Music & Live', query: 'Taylor Swift', isPlaylist: true, gradient: 'linear-gradient(135deg, #a855f7 0%, #4c1d95 100%)', tag: 'TAYLOR' },
        { title: 'Disney Hits Sing-Along', subtitle: 'Classic & Modern Disney', query: 'Disney Hits', isPlaylist: true, gradient: 'linear-gradient(135deg, #3b82f6 0%, #1e3a8a 100%)', tag: 'DISNEY' },
        { title: 'Lofi Girl Radio', subtitle: 'Beats to Relax / Study To', query: 'Lofi Girl chill beats', isPlaylist: true, gradient: 'linear-gradient(135deg, #f43f5e 0%, #881337 100%)', tag: 'CHILL' },
        { title: 'Top Pop Hits 2026', subtitle: 'Trending Hits on YouTube', query: 'Top Pop Hits 2026', isPlaylist: true, gradient: 'linear-gradient(135deg, #ef4444 0%, #991b1b 100%)', tag: 'TRENDING' },
        { title: '90s & 00s Throwbacks', subtitle: 'Iconic Throwback Hits', query: '2000s Throwback Hits', isPlaylist: true, gradient: 'linear-gradient(135deg, #ec4899 0%, #701a75 100%)', tag: 'THROWBACK' },
        { title: 'Classic Rock Legends', subtitle: 'Greatest Rock Anthems', query: 'Classic Rock Anthems', isPlaylist: true, gradient: 'linear-gradient(135deg, #f59e0b 0%, #78350f 100%)', tag: 'ROCK' },
        { title: 'Acoustic Sessions', subtitle: 'Unplugged Performances', query: 'Acoustic Covers Hits', isPlaylist: true, gradient: 'linear-gradient(135deg, #06b6d4 0%, #164e63 100%)', tag: 'UNPLUGGED' },
        { title: '4K Ambient & Piano', subtitle: 'Relaxing Instrumental', query: 'Relaxing Piano Ambient Music', isPlaylist: true, gradient: 'linear-gradient(135deg, #10b981 0%, #064e3b 100%)', tag: 'AMBIENT' }
      ]
    };
  }

  // Static baseline of Cast speaker groups and room speakers/displays, extended dynamically at runtime.
  _buildDefaultTargets() {
    const ICON_SPEAKER = 'M12,12A3,3 0 0,0 9,15A3,3 0 0,0 12,18A3,3 0 0,0 15,15A3,3 0 0,0 12,12M17,2H7C5.89,2 5,2.89 5,4V20A2,2 0 0,0 7,22H17A2,2 0 0,0 19,20V4C19,2.89 18.1,2 17,2Z';
    const ICON_DISPLAY = 'M21,3H3C1.89,3 1,3.89 1,5V17A2,2 0 0,0 3,19H8V21H16V19H21A2,2 0 0,0 23,17V5C23,3.89 22.1,3 21,3M21,17H3V5H21V17Z';
    return [
      // Primary Speaker Groups — Auto-synced with live Google Home Cast group memberships via now_playing
      {
        id: 'whole_house',
        name: 'Whole House',
        shortName: 'Whole House',
        pillLabel: 'Whole House',
        subtitle: 'All 8 Cast Speakers',
        category: 'groups',
        type: 'cast_group',
        entityId: 'media_player.whole_house',
        icon: 'M12,3L2,12H5V20H19V12H22L12,3Z',
        members: [
          'media_player.family_room_speaker',
          'media_player.living_room_speaker',
          'media_player.kitchen_display',
          'media_player.office_display',
          'media_player.playroom_display',
          'media_player.master_bedroom_display',
          'media_player.guest_room_speaker',
          'media_player.master_bathroom_speaker'
        ]
      },
      {
        id: 'downstairs',
        name: 'Downstairs',
        shortName: 'Downstairs',
        pillLabel: 'Downstairs',
        subtitle: 'Main Floor Group (2)',
        category: 'groups',
        type: 'cast_group',
        entityId: 'media_player.downstairs',
        icon: 'M19,10H5V19H19V10M21,10V19A2,2 0 0,1 19,21H5A2,2 0 0,1 3,19V10A2,2 0 0,1 5,8H19A2,2 0 0,1 21,10M19,5H5V3H19V5Z',
        members: [
          'media_player.family_room_speaker',
          'media_player.living_room_speaker'
        ]
      },
      {
        id: 'upstairs',
        name: 'Upstairs',
        shortName: 'Upstairs',
        pillLabel: 'Upstairs',
        subtitle: 'Second Floor Group (5)',
        category: 'groups',
        type: 'cast_group',
        entityId: 'media_player.upstairs',
        icon: 'M5,14H19V5H5V14M3,14V5A2,2 0 0,1 5,3H19A2,2 0 0,1 21,5V14A2,2 0 0,1 19,16H5A2,2 0 0,1 3,14M5,19H19V21H5V19Z',
        members: [
          'media_player.master_bedroom_display',
          'media_player.office_display',
          'media_player.playroom_display',
          'media_player.guest_room_speaker',
          'media_player.master_bathroom_speaker'
        ]
      },
      {
        id: 'master_bedroom_group',
        name: 'Master Bed Group',
        shortName: 'Master Group',
        pillLabel: 'Master Bed',
        subtitle: 'Master Group (3)',
        category: 'groups',
        type: 'cast_group',
        entityId: 'media_player.master_bedroom',
        icon: 'M19,7H5V14H3V5H1V20H3V17H21V20H23V11A4,4 0 0,0 19,7M7,13A3,3 0 0,0 10,10A3,3 0 0,0 7,7A3,3 0 0,0 4,10A3,3 0 0,0 7,13Z',
        members: [
          'media_player.master_bedroom_display',
          'media_player.office_display',
          'media_player.master_bathroom_speaker'
        ]
      },

      // Individual Room Speakers & Smart Displays — Auto-extended with newly added Cast speakers
      {
        id: 'family_room_speaker',
        name: 'Family Room Speaker',
        shortName: 'Family Room',
        pillLabel: 'Family Room',
        subtitle: 'Nest Audio Speaker',
        category: 'rooms',
        type: 'cast_speaker',
        entityId: 'media_player.family_room_speaker',
        icon: ICON_SPEAKER
      },
      {
        id: 'living_room_speaker',
        name: 'Living Room Speaker',
        shortName: 'Living Room',
        pillLabel: 'Living Room',
        subtitle: 'Nest Audio Speaker',
        category: 'rooms',
        type: 'cast_speaker',
        entityId: 'media_player.living_room_speaker',
        icon: ICON_SPEAKER
      },
      {
        id: 'kitchen_display',
        name: 'Kitchen Display',
        shortName: 'Kitchen',
        pillLabel: 'Kitchen',
        subtitle: 'Nest Hub Display',
        category: 'rooms',
        type: 'cast_display',
        entityId: 'media_player.kitchen_display',
        icon: ICON_DISPLAY
      },
      {
        id: 'office_display',
        name: 'Office Display',
        shortName: 'Office',
        pillLabel: 'Office',
        subtitle: 'Nest Hub Display',
        category: 'rooms',
        type: 'cast_display',
        entityId: 'media_player.office_display',
        icon: ICON_DISPLAY
      },
      {
        id: 'playroom_display',
        name: 'Playroom Display',
        shortName: 'Playroom Hub',
        pillLabel: 'Playroom',
        subtitle: 'Nest Hub Display',
        category: 'rooms',
        type: 'cast_display',
        entityId: 'media_player.playroom_display',
        icon: ICON_DISPLAY
      },
      {
        id: 'master_bedroom_display',
        name: 'Master Bed Display',
        shortName: 'Master Hub',
        pillLabel: 'Master Hub',
        subtitle: 'Nest Hub Display',
        category: 'rooms',
        type: 'cast_display',
        entityId: 'media_player.master_bedroom_display',
        icon: ICON_DISPLAY
      },
      {
        id: 'guest_room_speaker',
        name: 'Guest Room Speaker',
        shortName: 'Guest Room',
        pillLabel: 'Guest Room',
        subtitle: 'Google Home Speaker',
        category: 'rooms',
        type: 'cast_speaker',
        entityId: 'media_player.guest_room_speaker',
        icon: ICON_SPEAKER
      },
      {
        id: 'master_bathroom_speaker',
        name: 'Master Bathroom Speaker',
        shortName: 'Master Bath',
        pillLabel: 'Master Bath',
        subtitle: 'Google Home Speaker',
        category: 'rooms',
        type: 'cast_speaker',
        entityId: 'media_player.master_bathroom_speaker',
        icon: ICON_SPEAKER
      }
    ];
  }

  // Merges newly discovered Google Home Cast groups/speakers and refreshes live member lists & count subtitles.
  _syncDynamicTargets(castCatalog, liveGroupMembers) {
    if (!Array.isArray(this._targets)) this._targets = this._buildDefaultTargets();
    let changed = false;
    const ICON_GROUP = 'M12,3L2,12H5V20H19V12H22L12,3Z';
    const ICON_SPEAKER = 'M12,12A3,3 0 0,0 9,15A3,3 0 0,0 12,18A3,3 0 0,0 15,15A3,3 0 0,0 12,12M17,2H7C5.89,2 5,2.89 5,4V20A2,2 0 0,0 7,22H17A2,2 0 0,0 19,20V4C19,2.89 18.1,2 17,2Z';
    const ICON_DISPLAY = 'M21,3H3C1.89,3 1,3.89 1,5V17A2,2 0 0,0 3,19H8V21H16V19H21A2,2 0 0,0 23,17V5C23,3.89 22.1,3 21,3M21,17H3V5H21V17Z';

    const byEntity = new Map(this._targets.map((t) => [t.entityId, t]));
    const cleanShort = (name) => {
      const trimmed = String(name || '').trim();
      const low = trimmed.toLowerCase();
      for (const suffix of [' speaker', ' display']) {
        if (low.endsWith(suffix)) {
          return trimmed.slice(0, -suffix.length).trim() || trimmed;
        }
      }
      return trimmed;
    };

    // 1. Auto-discover any newly added Google Home Cast Groups
    if (castCatalog && Array.isArray(castCatalog.groups)) {
      for (const g of castCatalog.groups) {
        if (!g || !g.entity_id || byEntity.has(g.entity_id)) continue;
        const gName = String(g.name || g.entity_id.replace(/^media_player\./, '').replace(/_/g, ' '));
        const liveMems = (liveGroupMembers && Array.isArray(liveGroupMembers[g.entity_id])) ? liveGroupMembers[g.entity_id] : [];
        const newGrp = {
          id: g.entity_id.replace(/^media_player\./, ''),
          name: gName,
          shortName: gName,
          pillLabel: gName,
          subtitle: liveMems.length > 0 ? `Speaker Group (${liveMems.length})` : 'Google Home Group',
          category: 'groups',
          type: 'cast_group',
          entityId: g.entity_id,
          icon: ICON_GROUP,
          members: [...liveMems],
        };
        const firstRoomIdx = this._targets.findIndex((t) => t.category === 'rooms');
        if (firstRoomIdx >= 0) this._targets.splice(firstRoomIdx, 0, newGrp);
        else this._targets.push(newGrp);
        byEntity.set(g.entity_id, newGrp);
        changed = true;
      }
    }

    // 2. Auto-discover any newly added Google Home / Nest Speakers & Displays
    if (castCatalog && Array.isArray(castCatalog.rooms)) {
      for (const r of castCatalog.rooms) {
        if (!r || !r.entity_id || byEntity.has(r.entity_id)) continue;
        const rName = String(r.name || r.entity_id.replace(/^media_player\./, '').replace(/_/g, ' '));
        const isDisp = r.type === 'cast_display';
        const newRoom = {
          id: r.entity_id.replace(/^media_player\./, ''),
          name: rName,
          shortName: cleanShort(rName),
          pillLabel: cleanShort(rName),
          subtitle: r.model || (isDisp ? 'Nest Hub Display' : 'Google Home Speaker'),
          category: 'rooms',
          type: isDisp ? 'cast_display' : 'cast_speaker',
          entityId: r.entity_id,
          icon: isDisp ? ICON_DISPLAY : ICON_SPEAKER,
        };
        this._targets.push(newRoom);
        byEntity.set(r.entity_id, newRoom);
        changed = true;
      }
    }

    // 3. Sync live Google Home group memberships & member-count subtitles
    if (liveGroupMembers && typeof liveGroupMembers === 'object') {
      for (const t of this._targets) {
        if (t.category !== 'groups') continue;
        const liveMems = liveGroupMembers[t.entityId];
        if (Array.isArray(liveMems) && liveMems.length > 0) {
          const prevMems = JSON.stringify(t.members || []);
          const nextMems = JSON.stringify(liveMems);
          if (prevMems !== nextMems) {
            t.members = [...liveMems];
            changed = true;
          }
          const nextSub = t.id === 'whole_house'
            ? `All ${liveMems.length} Cast Speakers`
            : t.id === 'upstairs'
              ? `Second Floor Group (${liveMems.length})`
              : t.id === 'downstairs'
                ? `Main Floor Group (${liveMems.length})`
                : `${t.shortName} (${liveMems.length})`;
          if (t.subtitle !== nextSub) {
            t.subtitle = nextSub;
            changed = true;
          }
        }
      }
    }
    return changed;
  }

  // === Lifecycle, Backend Polling & Responsive Layout ===

  // Binds responsive layout, polls backend now_playing metadata every 5s, and ticks seek progress at 1Hz while visible.
  connectedCallback() {
    this._bindResponsiveLayout((_layout, metrics) => this._applyLayoutMode(metrics));
    this._installPullToRefreshBlocker();
    void this._fetchFavorites();
    void this._fetchNowPlaying();
    if (!this._pollTimer) {
      this._pollTimer = setInterval(() => {
        if (!document.hidden) void this._fetchNowPlaying();
      }, 5000);
    }
    if (!this._progressTimer) {
      this._progressTimer = setInterval(() => {
        if (!document.hidden) this._tickProgress();
      }, 1000);
    }
  }

  disconnectedCallback() {
    this._unbindResponsiveLayout();
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._progressTimer) {
      clearInterval(this._progressTimer);
      this._progressTimer = null;
    }
    if (this._switchTimer) {
      clearTimeout(this._switchTimer);
      this._switchTimer = null;
    }
    this._searchModalOpen = false;
    this._closePortals(['music-search']);
  }

  // Loads pinned Favorites and Music Assistant playlists/connection status from the backend.
  async _fetchFavorites() {
    try {
      const data = await this._apiGet('favorites', { op: 'get' });
      if (data) {
        let changed = false;
        if (Array.isArray(data.favorites)) {
          this._favorites = data.favorites;
          changed = true;
        }
        if (Array.isArray(data.ma_playlists)) {
          this._maPlaylists = data.ma_playlists;
          changed = true;
        }
        if (typeof data.ma_connected === 'boolean') {
          this._maConnected = data.ma_connected;
          changed = true;
        }
        if (changed) {
          this._lastSignature = '';
          this._updateUI();
        }
      }
    } catch (e) {}
  }

  async _toggleFavoriteItem(item) {
    if (!item || !item.title) return;
    try {
      const data = await this._apiGet('favorites', {
        op: 'toggle',
        id: item.id || '',
        title: item.title || '',
        artist: item.artist || item.subtitle || '',
        q: item.query || `${item.title} ${item.artist || ''}`.trim(),
        thumb: item.thumb || item.thumbnail || '',
        is_playlist: (item.isPlaylist || item.is_playlist) ? '1' : '0',
        service: item.service || this._activeService,
        ma_item_id: item.ma_item_id || '',
        ma_provider: item.ma_provider || '',
        uri: item.uri || ''
      });
      if (data && Array.isArray(data.favorites)) {
        this._favorites = data.favorites;
        if (Array.isArray(data.ma_playlists)) {
          this._maPlaylists = data.ma_playlists;
        }
        this._showToast(`★ Updated Favorites`);
        this._lastSignature = '';
        this._updateUI();
      }
    } catch (e) {}
  }

  _isFavorited(title, artist = '') {
    if (!title) return false;
    const tLow = title.toLowerCase();
    const aLow = (artist || '').toLowerCase();
    return this._favorites.some((f) => {
      const ft = (f.title || '').toLowerCase();
      const fa = (f.artist || '').toLowerCase();
      return ft === tLow && (!aLow || !fa || fa === aLow);
    });
  }

  // Polls active track metadata, Cast device volumes, live group memberships, and Music Assistant playlists.
  async _fetchNowPlaying() {
    try {
      const data = await this._apiGet('now_playing');
      if (data) {
        let changed = false;
        if (data && data.active_tracks) {
          const prev = JSON.stringify(this._serverActiveTracks);
          const next = JSON.stringify(data.active_tracks);
          this._serverActiveTracks = data.active_tracks;
          if (prev !== next) changed = true;
        }
        if (data && data.device_volumes) {
          const prevV = JSON.stringify(this._deviceVolumes || {});
          const nextV = JSON.stringify(data.device_volumes);
          this._deviceVolumes = data.device_volumes;
          if (prevV !== nextV) changed = true;
        }
        if (data && data.group_members_live && typeof data.group_members_live === 'object') {
          const prevG = JSON.stringify(this._liveGroupMembers || {});
          const nextG = JSON.stringify(data.group_members_live);
          this._liveGroupMembers = data.group_members_live;
          if (prevG !== nextG) changed = true;
        }
        if (data && (data.cast_catalog || data.group_members_live)) {
          if (this._syncDynamicTargets(data.cast_catalog, this._liveGroupMembers)) {
            changed = true;
          }
        }
        if (data && typeof data.ma_connected === 'boolean' && this._maConnected !== data.ma_connected) {
          this._maConnected = data.ma_connected;
          changed = true;
        }
        if (data && Array.isArray(data.ma_playlists)) {
          const prevPl = JSON.stringify((this._maPlaylists || []).map((p) => p.id));
          const nextPl = JSON.stringify(data.ma_playlists.map((p) => p.id));
          this._maPlaylists = data.ma_playlists;
          if (prevPl !== nextPl) changed = true;
        }
        if (changed) {
          this._lastSignature = '';
          this._updateUI();
        }
      }
    } catch (e) {}
  }

  _isFavExpanded() {
    return this._favExpanded !== null ? Boolean(this._favExpanded) : Boolean(this._isDesktopWide);
  }

  _isMaLibExpanded() {
    return this._maLibExpanded !== null ? Boolean(this._maLibExpanded) : Boolean(this._isDesktopWide);
  }

  // Switches portrait, phone-landscape, and wide layouts and auto-expands carousels on desktop unless overridden.
  _applyLayoutMode(metrics = null, skipRedraw = false) {
    if (!this.shadowRoot) return;
    const shell = this.shadowRoot.getElementById('musicShell');
    if (!shell) return;

    const hostWidth = (metrics && metrics.width) || this.getBoundingClientRect().width || window.innerWidth;
    const vw = (metrics && metrics.vw) || window.innerWidth;
    const vh = (metrics && metrics.vh) || window.innerHeight;
    const isLandscapeViewport = metrics ? Boolean(metrics.isLandscape) : (vw > vh);

    shell.classList.remove('mode-portrait', 'mode-phone-landscape', 'mode-wide');

    let nextWide = false;
    if (isLandscapeViewport && vh <= 540 && hostWidth >= 460) {
      shell.classList.add('mode-phone-landscape');
    } else if (hostWidth >= 680) {
      shell.classList.add('mode-wide');
      nextWide = true;
    } else {
      shell.classList.add('mode-portrait');
    }

    if (this._isDesktopWide !== nextWide) {
      this._isDesktopWide = nextWide;
      if (!skipRedraw && this._initialized && this._hass && (this._favExpanded === null || this._maLibExpanded === null)) {
        this._lastSignature = '';
        this._updateUI();
      }
    }
  }

  _updateLayoutMode(skipRedraw = false) {
    this._applyLayoutMode(null, skipRedraw);
  }

  setConfig(config) {
    this._config = config || {};
    if (this._config.default_target) {
      this._activeTargetId = this._config.default_target;
    }
  }

  // Auto-selects an actively playing target on first load and re-renders only when the state signature changes.
  set hass(hass) {
    this._hass = hass;
    if (!this._hasAutoSelectedTarget && hass && hass.states) {
      this._hasAutoSelectedTarget = true;
      const curTarget = this._getTarget();
      const curState = hass.states[curTarget.entityId];
      if (!curState || curState.state !== 'playing') {
        const playingTarget = this._targets.find((t) => {
          const st = hass.states[t.entityId];
          return st && st.state === 'playing';
        });
        if (playingTarget) {
          this._activeTargetId = playingTarget.id;
        }
      }
    }
    const sig = this._computeSignature(hass);
    if (!this._initialized) {
      this._renderSkeleton();
      this._initialized = true;
      this._updateLayoutMode();
    }
    if (sig !== this._lastSignature) {
      this._lastSignature = sig;
      this._updateUI();
    }
  }

  // === Speaker Target Resolution & Track Metadata ===

  _getTarget(targetId = this._activeTargetId) {
    return this._targets.find((t) => t.id === targetId) || this._targets[0];
  }

  _getSelectedSpeakerEntities() {
    if (Array.isArray(this._selectedSpeakers) && this._selectedSpeakers.length > 0) {
      return [...this._selectedSpeakers];
    }
    const t = this._getTarget();
    if (t && t.category === 'groups') {
      return [...this._getGroupMembers(t)];
    }
    return t && t.entityId ? [t.entityId] : [];
  }

  _findMatchingGroupForSpeakers(speakerEntityIds) {
    if (!Array.isArray(speakerEntityIds) || speakerEntityIds.length < 2) return null;
    const selSet = new Set(speakerEntityIds);
    const groups = this._targets.filter((t) => t.category === 'groups');
    for (const g of groups) {
      const mems = this._getGroupMembers(g);
      if (mems.length === selSet.size && mems.every((m) => selSet.has(m))) {
        return g;
      }
    }
    return null;
  }

  // Normalizes active output into a single room, an exact matching Cast group, or a custom multi-speaker set.
  _getEffectiveTargetInfo() {
    const rooms = this._targets.filter((t) => t.category === 'rooms');
    const roomByEntity = new Map(rooms.map((r) => [r.entityId, r]));

    if (Array.isArray(this._selectedSpeakers) && this._selectedSpeakers.length > 0) {
      if (this._selectedSpeakers.length === 1) {
        const singleEid = this._selectedSpeakers[0];
        const roomObj = roomByEntity.get(singleEid);
        if (roomObj) {
          return {
            isCustomMulti: false,
            target: roomObj,
            entityId: roomObj.entityId,
            entityIds: [roomObj.entityId],
            speakerEntityIds: [roomObj.entityId],
            shortName: roomObj.shortName,
            subtitle: roomObj.subtitle,
            metaKey: roomObj.id,
          };
        }
      }
      const matchedGrp = this._findMatchingGroupForSpeakers(this._selectedSpeakers);
      if (matchedGrp) {
        return {
          isCustomMulti: false,
          target: matchedGrp,
          entityId: matchedGrp.entityId,
          entityIds: [matchedGrp.entityId],
          speakerEntityIds: [...this._getGroupMembers(matchedGrp)],
          shortName: matchedGrp.shortName,
          subtitle: matchedGrp.subtitle,
          metaKey: matchedGrp.id,
        };
      }
      const names = this._selectedSpeakers.map((eid) => (roomByEntity.get(eid) ? roomByEntity.get(eid).shortName : eid.replace(/^media_player\./, '')));
      const shortLbl = names.length <= 2 ? names.join(' + ') : `Custom (${names.length} Speakers)`;
      return {
        isCustomMulti: true,
        target: null,
        entityId: this._selectedSpeakers[0],
        entityIds: [...this._selectedSpeakers],
        speakerEntityIds: [...this._selectedSpeakers],
        shortName: shortLbl,
        subtitle: names.join(', '),
        metaKey: `custom:${[...this._selectedSpeakers].sort((a, b) => String(a).localeCompare(String(b))).join(',')}`,
      };
    }

    const t = this._getTarget();
    const spks = t.category === 'groups' ? [...this._getGroupMembers(t)] : [t.entityId];
    return {
      isCustomMulti: false,
      target: t,
      entityId: t.entityId,
      entityIds: [t.entityId],
      speakerEntityIds: spks,
      shortName: t.shortName,
      subtitle: t.subtitle,
      metaKey: t.id,
    };
  }

  // Locates whichever target is currently playing (current selection -> Cast groups -> individual rooms) for handoff.
  _findCurrentlyPlayingSource(preferredInfo = null) {
    if (!this._hass || !this._hass.states) return null;
    const isEntityActive = (eid) => {
      const st = this._getEffectiveStateObj(eid);
      return Boolean(st && (st.state === 'playing' || st.state === 'paused' || st.state === 'buffering'));
    };

    // 1. Check currently selected target / custom multi-selection first
    if (preferredInfo && Array.isArray(preferredInfo.entityIds) && preferredInfo.entityIds.length > 0) {
      const activeFromPref = preferredInfo.entityIds.filter(isEntityActive);
      const optMeta = this._lastPlayedMeta[preferredInfo.metaKey];
      const hasFreshOpt = Boolean(optMeta && Date.now() < optMeta.expires && optMeta.title && !optMeta.title.startsWith('Loading '));
      if (activeFromPref.length > 0 || (hasFreshOpt && activeFromPref.length > 0)) {
        const track = this._getResolvedTrackForEntity(activeFromPref[0] || preferredInfo.entityId, preferredInfo.metaKey);
        return {
          entityId: activeFromPref[0] || preferredInfo.entityId,
          entityIds: activeFromPref.length > 0 ? activeFromPref : [...preferredInfo.entityIds],
          metaKey: preferredInfo.metaKey,
          track,
        };
      }
    }

    // 2. Scan all Cast groups first (preferring native groups over individual members)
    const groups = this._targets.filter((t) => t.category === 'groups');
    for (const g of groups) {
      const direct = this._hass.states[g.entityId];
      if (direct && (direct.state === 'playing' || direct.state === 'paused' || direct.state === 'buffering')) {
        return {
          entityId: g.entityId,
          entityIds: [g.entityId],
          metaKey: g.id,
          track: this._getResolvedTrackForEntity(g.entityId, g.id),
        };
      }
    }

    // 3. Scan individual rooms
    const playingRooms = this._targets
      .filter((t) => t.category === 'rooms')
      .filter((r) => {
        const st = this._hass.states[r.entityId];
        return st && (st.state === 'playing' || st.state === 'paused' || st.state === 'buffering');
      });
    if (playingRooms.length > 0) {
      return {
        entityId: playingRooms[0].entityId,
        entityIds: playingRooms.map((r) => r.entityId),
        metaKey: playingRooms.length === 1 ? playingRooms[0].id : `custom:${playingRooms.map((r) => r.entityId).sort((a, b) => a.localeCompare(b)).join(',')}`,
        track: this._getResolvedTrackForEntity(playingRooms[0].entityId, playingRooms[0].id),
      };
    }
    return null;
  }

  // Resolves HA entity state; for unavailable Cast groups, falls back to online member state without false positives.
  _getEffectiveStateObj(entityId) {
    if (!this._hass || !entityId) return null;
    const direct = this._hass.states[entityId];
    if (direct && direct.state !== 'unavailable') return direct;
    const grp = this._targets.find((t) => t.entityId === entityId && t.category === 'groups');
    if (grp) {
      const members = this._getGroupMembers(grp);
      const onlineMembers = members
        .map((m) => this._hass.states[m])
        .filter((ms) => ms && ms.state !== 'unavailable');
      if (onlineMembers.length > 0) {
        // Only report an unavailable group as playing/active if ALL of its online members are playing/active!
        // (Prevents Whole House & Upstairs from falsely showing green when only Master Bed is playing!)
        const allActive = onlineMembers.every((ms) => ms.state === 'playing' || ms.state === 'paused' || ms.state === 'buffering');
        if (allActive) {
          return onlineMembers.find((ms) => ms.state === 'playing') || onlineMembers[0];
        }
        return onlineMembers.find((ms) => ms.state !== 'playing' && ms.state !== 'paused' && ms.state !== 'buffering') || onlineMembers[0];
      }
    }
    return direct || null;
  }

  // Merges optimistic metadata, backend active_tracks, and Cast attributes, stripping generic receiver names.
  _getResolvedTrackForEntity(entityId, targetId = null) {
    const st = this._getEffectiveStateObj(entityId);
    const isActiveState = st && (st.state === 'playing' || st.state === 'paused' || st.state === 'buffering');
    let srv = this._serverActiveTracks && this._serverActiveTracks[entityId];
    if (!srv && st && st.entity_id && this._serverActiveTracks && this._serverActiveTracks[st.entity_id]) {
      srv = this._serverActiveTracks[st.entity_id];
    }
    if (!srv && isActiveState && this._serverActiveTracks && this._serverActiveTracks._latest) {
      srv = this._serverActiveTracks._latest;
    }
    const opt = targetId && this._lastPlayedMeta[targetId] && Date.now() < this._lastPlayedMeta[targetId].expires
      ? this._lastPlayedMeta[targetId]
      : null;

    let rawTitle = (st && st.attributes && st.attributes.media_title) || '';
    let rawArtist = (st && st.attributes && st.attributes.media_artist) || '';
    let rawThumb = (st && st.attributes && st.attributes.entity_picture) || '';

    // Filter out generic Cast receiver names
    if (rawArtist === 'Default Media Receiver' || rawArtist === 'Spotify' || rawArtist === 'YouTube') {
      rawArtist = '';
    }
    if (rawTitle === 'Default Media Receiver' || rawTitle === 'Home Assistant Music') {
      rawTitle = '';
    }

    // Parse "Song — Artist" or "Song - Artist" if combined in media_title
    if (rawTitle && !rawArtist) {
      if (rawTitle.includes(' — ')) {
        const parts = rawTitle.split(' — ');
        rawTitle = parts[0].trim();
        rawArtist = parts.slice(1).join(' — ').trim();
      } else if (rawTitle.includes(' - ')) {
        const parts = rawTitle.split(' - ');
        rawTitle = parts[0].trim();
        rawArtist = parts.slice(1).join(' - ').trim();
      }
    }

    if (opt) {
      // If Music Assistant or server advanced to a newer/different song, prefer the live track over stale optimistic metadata
      const srvAdvanced = Boolean(
        isActiveState &&
        srv &&
        srv.title &&
        opt.title &&
        !opt.title.startsWith('Loading ') &&
        srv.title.toLowerCase() !== opt.title.toLowerCase() &&
        (!opt.startedAt || ((srv.updated_at || srv.started_at || 0) * 1000) > opt.startedAt + 1500)
      );
      if (srvAdvanced) {
        return {
          title: srv.title,
          artist: srv.artist || rawArtist,
          thumb: srv.thumb || rawThumb,
          playlistName: srv.playlist_name || opt.playlistName || ''
        };
      }
      return {
        title: opt.title || (srv && srv.title) || rawTitle,
        artist: opt.artist || (srv && srv.artist) || rawArtist,
        thumb: opt.thumb || (srv && srv.thumb) || rawThumb,
        playlistName: opt.playlistName || (srv && srv.playlist_name) || ''
      };
    }

    if (isActiveState && srv && srv.title) {
      return {
        title: srv.title,
        artist: srv.artist || rawArtist,
        thumb: srv.thumb || rawThumb,
        playlistName: srv.playlist_name || ''
      };
    }

    if (isActiveState && rawTitle) {
      return {
        title: rawTitle,
        artist: rawArtist || (srv && srv.artist) || '',
        thumb: rawThumb || (srv && srv.thumb) || '',
        playlistName: (srv && srv.playlist_name) || ''
      };
    }

    return null;
  }

  // Builds a fingerprint of UI state, server metadata, favorites, and Cast entities to skip redundant redraws.
  _computeSignature(hass) {
    const parts = [
      this._activeService,
      this._activeTargetId,
      this._lastGroupId,
      JSON.stringify(this._selectedSpeakers || []),
      this._isTransferring,
      this._showRoomsDrawer,
      this._isFavExpanded(),
      this._isMaLibExpanded(),
      this._maConnected,
      this._hideExplicit,
      this._shuffleEnabled,
      this._searchModalOpen,
      this._isSearching,
      JSON.stringify(this._searchResults.map((r) => r.id)),
      JSON.stringify(this._lastPlayedMeta),
      JSON.stringify(this._serverActiveTracks),
      JSON.stringify(this._deviceVolumes || {}),
      JSON.stringify(this._liveGroupMembers || {}),
      JSON.stringify(this._optimisticVolumes || {}),
      JSON.stringify(this._favorites.map((f) => `${f.id || f.title}:${f.thumb || ''}`)),
      JSON.stringify((this._maPlaylists || []).map((p) => `${p.id}:${p.thumb || ''}`))
    ];
    for (const t of this._targets) {
      const st = hass.states[t.entityId];
      if (st) {
        parts.push(`${t.id}:${st.state}:${st.attributes.volume_level}:${st.attributes.is_volume_muted}:${st.attributes.media_title}:${st.attributes.media_artist}:${st.attributes.entity_picture}`);
      }
    }
    return parts.join('|');
  }

  // === Playback Controls, Speaker Handoff & Search ===

  _toggleHideExplicit() {
    this._hideExplicit = !this._hideExplicit;
    try {
      window.localStorage.setItem('unified_music_hide_explicit', this._hideExplicit ? '1' : '0');
    } catch (e) {}
    this._showToast(
      this._hideExplicit
        ? '🛡️ Clean Filter ON — Explicit songs excluded'
        : 'Explicit Filter OFF — Showing all songs'
    );
    if (this._searchModalOpen && this._searchQuery.trim()) {
      void this._performSearch(this._searchQuery.trim());
    }
  }

  async _toggleShuffle() {
    this._shuffleEnabled = !this._shuffleEnabled;
    try {
      window.localStorage.setItem('unified_music_shuffle', this._shuffleEnabled ? '1' : '0');
    } catch (e) {}
    const info = this._getEffectiveTargetInfo();
    this._showToast(
      this._shuffleEnabled
        ? '🔀 Shuffle ON — Queue randomized'
        : '➡ Shuffle OFF — Playing in order'
    );
    this._lastSignature = '';
    this._updateUI();
    try {
      await this._apiGet('shuffle_queue', {
        entity_id: info.entityId,
        entity_ids: info.entityIds.join(','),
        shuffle: this._shuffleEnabled ? '1' : '0'
      });
    } catch (e) {}
  }

  _showToast(msg, tone = 'info') {
    if (window.HubCore && typeof window.HubCore.toast === 'function') {
      window.HubCore.toast(msg, { tone, duration: 4500 });
    }
  }

  _selectService(svc) {
    if (svc !== 'spotify' && svc !== 'youtube') return;
    this._activeService = svc;
    this._lastSignature = '';
    this._updateUI();
    if (this._searchModalOpen && this._searchQuery.trim()) {
      void this._performSearch(this._searchQuery.trim());
    }
  }

  // Switches active group/room and immediately transfers live playback when music is playing elsewhere.
  _selectTarget(targetId) {
    const prevInfo = this._getEffectiveTargetInfo();
    const activeSource = this._findCurrentlyPlayingSource(prevInfo);
    const nextTarget = this._getTarget(targetId);

    this._activeTargetId = targetId;
    this._selectedSpeakers = null;
    if (nextTarget && nextTarget.category === 'groups') {
      this._lastGroupId = nextTarget.id;
    }

    const nextInfo = this._getEffectiveTargetInfo();
    const sameTarget = activeSource &&
      activeSource.entityIds.length === nextInfo.entityIds.length &&
      activeSource.entityIds.every((id) => nextInfo.entityIds.includes(id));

    if (activeSource && !sameTarget) {
      this._scheduleTransferPlayback(activeSource, nextInfo, 0);
    } else {
      if (this._switchTimer) {
        clearTimeout(this._switchTimer);
        this._switchTimer = null;
      }
      this._lastSignature = '';
      this._updateUI();
    }
  }

  // Toggles an individual speaker in multi-select mode, snapping to exact Cast groups and debouncing transfer by 650ms.
  _toggleSpeakerSelection(speakerEntityId) {
    if (!speakerEntityId) return;
    const prevInfo = this._getEffectiveTargetInfo();
    const activeSource = this._findCurrentlyPlayingSource(prevInfo);

    const curSpks = this._getSelectedSpeakerEntities();
    let nextSpks;
    if (curSpks.includes(speakerEntityId)) {
      if (curSpks.length <= 1) {
        this._showToast('Keep at least 1 speaker selected');
        return;
      }
      nextSpks = curSpks.filter((id) => id !== speakerEntityId);
    } else {
      nextSpks = [...curSpks, speakerEntityId];
    }

    const matchedGrp = this._findMatchingGroupForSpeakers(nextSpks);
    if (matchedGrp) {
      this._activeTargetId = matchedGrp.id;
      this._selectedSpeakers = null;
    } else if (nextSpks.length === 1) {
      const roomObj = this._targets.find((t) => t.category === 'rooms' && t.entityId === nextSpks[0]);
      if (roomObj) {
        this._activeTargetId = roomObj.id;
        this._selectedSpeakers = null;
      } else {
        this._selectedSpeakers = nextSpks;
      }
    } else {
      this._selectedSpeakers = nextSpks;
    }

    const nextInfo = this._getEffectiveTargetInfo();
    const sameTarget = activeSource &&
      activeSource.entityIds.length === nextInfo.entityIds.length &&
      activeSource.entityIds.every((id) => nextInfo.entityIds.includes(id));

    if (activeSource && !sameTarget) {
      this._scheduleTransferPlayback(activeSource, nextInfo, 650);
    } else {
      if (this._switchTimer) {
        clearTimeout(this._switchTimer);
        this._switchTimer = null;
      }
      this._lastSignature = '';
      this._updateUI();
    }
  }

  // Carries track metadata/position across immediately and calls backend transfer_cast so playback hands off seamlessly.
  _scheduleTransferPlayback(activeSource, nextInfo, debounceMs = 0) {
    if (this._switchTimer) {
      clearTimeout(this._switchTimer);
      this._switchTimer = null;
    }

    // Carry over track metadata immediately so UI never flashes "Ready on ..." while switching!
    const srcTrack = activeSource.track || this._getResolvedTrackForEntity(activeSource.entityId, activeSource.metaKey);
    const { position, duration } = this._getCurrentPlaybackTime({
      id: activeSource.metaKey,
      entityId: activeSource.entityId,
    });
    if (srcTrack && srcTrack.title) {
      const durSec = Number(duration || 210);
      const posSec = Number(position || 0);
      const carriedTrack = {
        video_id: '',
        title: srcTrack.title,
        artist: srcTrack.artist || '',
        thumb: srcTrack.thumb || '',
        playlist_name: srcTrack.playlistName || '',
        duration: durSec,
        seek_offset: 0,
        started_at: (Date.now() / 1000) - posSec,
      };
      for (const eid of nextInfo.entityIds) {
        this._serverActiveTracks[eid] = { ...carriedTrack };
      }
      this._serverActiveTracks._latest = { ...carriedTrack };
      this._lastPlayedMeta[nextInfo.metaKey] = {
        title: srcTrack.title,
        artist: srcTrack.artist || `Switching to ${nextInfo.shortName}...`,
        thumb: srcTrack.thumb || '',
        playlistName: srcTrack.playlistName || '',
        duration: durSec,
        seekOffset: 0,
        startedAt: Date.now() - (posSec * 1000),
        actionWallMs: Date.now(),
        service: this._activeService,
        expires: Date.now() + 60000,
      };
    }

    const titleLbl = (srcTrack && srcTrack.title) ? `"${srcTrack.title}"` : 'music';
    this._showToast(`🔄 Switching ${titleLbl} → ${nextInfo.shortName}...`);
    this._lastSignature = '';
    this._updateUI();

    const runTransfer = async () => {
      this._switchTimer = null;
      const latestInfo = this._getEffectiveTargetInfo();
      const liveSource = this._findCurrentlyPlayingSource(null) || activeSource;
      const alreadySame = liveSource &&
        liveSource.entityIds.length === latestInfo.entityIds.length &&
        liveSource.entityIds.every((id) => latestInfo.entityIds.includes(id));
      if (alreadySame) return;

      this._isTransferring = true;
      try {
        const resp = await this._apiGet('transfer_cast', {
          source_entity_id: liveSource.entityId,
          source_entity_ids: liveSource.entityIds.join(','),
          entity_id: latestInfo.entityId,
          entity_ids: latestInfo.entityIds.join(','),
          title: (srcTrack && srcTrack.title) || '',
          artist: (srcTrack && srcTrack.artist) || '',
          thumb: (srcTrack && srcTrack.thumb) || '',
          playlist_name: (srcTrack && srcTrack.playlistName) || '',
          service: this._activeService,
        }, { raw: true });
        const data = await resp.json();
        if (data && data.ok) {
          const durSec = Number(data.duration || duration || 210);
          const elSec = Number(data.elapsed || position || 0);
          const nowSec = Date.now() / 1000;
          const trackObj = {
            video_id: '',
            title: data.title || (srcTrack && srcTrack.title) || 'Playing',
            artist: data.artist || (srcTrack && srcTrack.artist) || '',
            thumb: data.thumb || (srcTrack && srcTrack.thumb) || '',
            playlist_name: data.playlist_name || (srcTrack && srcTrack.playlistName) || '',
            duration: durSec,
            seek_offset: 0,
            started_at: nowSec - elSec,
          };
          for (const oldEid of (data.stopped_sources || liveSource.entityIds || [])) {
            if (!latestInfo.entityIds.includes(oldEid)) {
              delete this._serverActiveTracks[oldEid];
            }
          }
          if (liveSource.metaKey && liveSource.metaKey !== latestInfo.metaKey) {
            delete this._lastPlayedMeta[liveSource.metaKey];
          }
          for (const eid of latestInfo.entityIds) {
            this._serverActiveTracks[eid] = { ...trackObj };
          }
          this._serverActiveTracks._latest = { ...trackObj };
          this._lastPlayedMeta[latestInfo.metaKey] = {
            title: trackObj.title,
            artist: trackObj.artist,
            thumb: trackObj.thumb,
            playlistName: trackObj.playlist_name,
            duration: durSec,
            seekOffset: 0,
            startedAt: Date.now() - (elSec * 1000),
            actionWallMs: Date.now(),
            service: this._activeService,
            expires: Date.now() + 180000,
          };
          this._showToast(`▶ Playing "${trackObj.title}" on ${latestInfo.shortName}`);
        } else {
          this._showToast(`⚠️ Switch error: ${(data && data.error) || 'Could not transfer playback'}`);
        }
      } catch (err) {
        this._showToast(`⚠️ Error switching playback to ${latestInfo.shortName}`);
      } finally {
        this._isTransferring = false;
        this._lastSignature = '';
        this._updateUI();
        setTimeout(() => void this._fetchNowPlaying(), 900);
      }
    };

    if (debounceMs > 0) {
      this._switchTimer = setTimeout(() => { void runTransfer(); }, debounceMs);
    } else {
      void runTransfer();
    }
  }

  _openSearchModal(initialQuery = null) {
    this._searchModalOpen = true;
    this._lastSignature = '';
    this._updateUI();
    setTimeout(() => {
      if (!window.HubModal) return;
      const portal = window.HubModal.getPortal('music-search');
      const modalInput = portal && portal.bodyEl ? portal.bodyEl.querySelector('#modalSearchInput') : null;
      if (modalInput) {
        if (initialQuery !== null) {
          modalInput.value = initialQuery;
        }
        modalInput.focus();
      }
    }, 40);
  }

  _closeSearchModal() {
    this._searchModalOpen = false;
    if (window.HubModal) {
      window.HubModal.closePortal('music-search', true);
    }
  }

  // Queries backend Spotify/YouTube search with the Clean filter flag and updates the search modal portal.
  async _performSearch(query) {
    const q = (query || '').trim();
    this._searchQuery = q;
    this._searchModalOpen = true;
    if (!q) {
      this._searchResults = [];
      this._isSearching = false;
      this._lastSignature = '';
      this._updateUI();
      return;
    }
    this._isSearching = true;
    this._lastSignature = '';
    this._updateUI();

    try {
      const hideExp = this._hideExplicit ? '1' : '0';
      const data = await this._apiGet('music_search', {
        service: this._activeService,
        hide_explicit: hideExp,
        q
      });
      if (data) {
        this._searchResults = Array.isArray(data.results) ? data.results : [];
      }
    } catch (e) {
      console.warn('Music search error:', e);
    } finally {
      this._isSearching = false;
      this._lastSignature = '';
      this._updateUI();
    }
  }

  // Starts a track, playlist, or Music Assistant URI on the effective target(s) with optimistic loading state.
  async _playMusicItem(item) {
    if (!this._hass) return;
    const info = this._getEffectiveTargetInfo();
    const service = item.service || this._activeService;
    const isPlaylist = Boolean(item.isPlaylist || item.is_playlist);
    const title = item.title || item.query || 'Music';
    const artist = item.artist || item.subtitle || '';
    const spokenQuery = item.query || (artist ? `${title} ${artist}` : title);

    if (this._searchModalOpen) {
      this._searchModalOpen = false;
    }

    this._lastPlayedItem = item;
    this._lastPlayedMeta[info.metaKey] = {
      title: isPlaylist ? `Loading ${title}...` : title,
      artist: isPlaylist ? `Picking track for ${info.shortName}...` : artist,
      thumb: item.thumb || item.thumbnail || '',
      playlistName: isPlaylist ? title : '',
      service,
      expires: Date.now() + 25000
    };

    this._showToast(`⏳ Starting "${title}" on ${info.shortName}...`);

    try {
      const vidParam = (!isPlaylist && (item.video_id || item.id)) ? String(item.video_id || item.id) : '';
      const durParam = (!isPlaylist && (item.duration_sec || item.duration)) ? String(item.duration_sec || item.duration) : '';
      const resp = await this._apiGet('play_cast', {
        entity_id: info.entityId,
        entity_ids: info.entityIds.join(','),
        service: service,
        is_playlist: isPlaylist ? '1' : '0',
        hide_explicit: this._hideExplicit ? '1' : '0',
        shuffle: this._shuffleEnabled ? '1' : '0',
        q: spokenQuery,
        title: title,
        artist: isPlaylist ? '' : artist,
        thumb: item.thumb || item.thumbnail || '',
        playlist_name: isPlaylist ? title : '',
        id: item.id ? String(item.id) : '',
        uri: item.uri ? String(item.uri) : '',
        ma_item_id: item.ma_item_id ? String(item.ma_item_id) : '',
        ma_provider: item.ma_provider ? String(item.ma_provider) : '',
        video_id: vidParam,
        duration: durParam
      }, { raw: true });
      const data = await resp.json();
      if (data && data.ok) {
        const durSec = Number(data.duration || 210);
        const nowSec = Date.now() / 1000;
        const trackObj = {
          video_id: data.video_id || '',
          title: data.title || title,
          artist: data.artist || artist || 'Unknown Artist',
          thumb: data.thumb || item.thumb || item.thumbnail || '',
          playlist_name: data.playlist_name || (isPlaylist ? title : ''),
          duration: durSec,
          seek_offset: 0,
          started_at: nowSec
        };
        for (const eid of info.entityIds) {
          this._serverActiveTracks[eid] = { ...trackObj };
        }
        this._serverActiveTracks._latest = { ...trackObj };
        this._lastPlayedMeta[info.metaKey] = {
          title: trackObj.title,
          artist: trackObj.artist,
          thumb: trackObj.thumb,
          playlistName: trackObj.playlist_name,
          duration: durSec,
          seekOffset: 0,
          startedAt: Date.now(),
          service,
          expires: Date.now() + 180000
        };
        this._showToast(`▶ "${trackObj.title}" — ${trackObj.artist}`);
        this._lastSignature = '';
        this._updateUI();
      } else {
        this._showToast(`⚠️ Stream error: ${(data && data.error) || 'Failed to start'}`);
      }
    } catch (err) {
      this._showToast(`⚠️ Error starting stream on ${info.shortName}`);
    }
  }

  // Steps the backend queue forward/backward, falling back to replaying the last item, top favorite, or first Quick Vibe.
  async _stepQueue(dir) {
    const info = this._getEffectiveTargetInfo();
    this._showToast(`⏳ Skipping to ${dir === 'next' ? 'next' : 'previous'} song...`);
    try {
      const data = await this._apiGet('queue_step', {
        entity_id: info.entityId,
        entity_ids: info.entityIds.join(','),
        hide_explicit: this._hideExplicit ? '1' : '0',
        dir
      });
      if (data && data.ok) {
        const durSec = Number(data.duration || 210);
        const nowSec = Date.now() / 1000;
        const trackObj = {
          video_id: data.video_id || '',
          title: data.title,
          artist: data.artist,
          thumb: data.thumb || '',
          playlist_name: data.playlist_name || '',
          duration: durSec,
          seek_offset: 0,
          started_at: nowSec
        };
        for (const eid of info.entityIds) {
          this._serverActiveTracks[eid] = { ...trackObj };
        }
        this._serverActiveTracks._latest = { ...trackObj };
        this._lastPlayedMeta[info.metaKey] = {
          title: trackObj.title,
          artist: trackObj.artist,
          thumb: trackObj.thumb,
          playlistName: trackObj.playlist_name,
          duration: durSec,
          seekOffset: 0,
          startedAt: Date.now(),
          service: this._activeService,
          expires: Date.now() + 180000
        };
        this._showToast(`▶ "${trackObj.title}" — ${trackObj.artist}`);
        this._lastSignature = '';
        this._updateUI();
        return;
      }
    } catch (e) {}
    const fallback = this._lastPlayedItem || this._favorites[0] || this._curatedPlaylists[this._activeService][0];
    if (fallback) {
      void this._playMusicItem(fallback);
    }
  }

  // === Playback Progress & Seek Bar Smoothing ===

  _formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const mins = Math.floor(s / 60);
    const rem = s % 60;
    return `${mins}:${rem < 10 ? '0' : ''}${rem}`;
  }

  // Computes elapsed playback position, preferring local wall-clock math for 5s after start/seek to smooth Cast lag.
  _getCurrentPlaybackTime(target = this._getTarget()) {
    const st = this._getEffectiveStateObj(target.entityId);
    const stateStr = (st && st.state) || 'off';
    const isActive = stateStr === 'playing' || stateStr === 'paused' || stateStr === 'buffering';
    const srv = (this._serverActiveTracks && (this._serverActiveTracks[target.entityId] || (st && this._serverActiveTracks[st.entity_id]) || this._serverActiveTracks._latest)) || null;
    const opt = (this._lastPlayedMeta && this._lastPlayedMeta[target.id] && Date.now() < this._lastPlayedMeta[target.id].expires)
      ? this._lastPlayedMeta[target.id]
      : null;

    const duration = Number(
      (srv && srv.duration) ||
      (opt && opt.duration) ||
      (st && st.attributes && st.attributes.media_duration) ||
      210
    );

    const seekOffset = Number(
      (opt && typeof opt.seekOffset === 'number' ? opt.seekOffset : undefined) ??
      (srv && typeof srv.seek_offset === 'number' ? srv.seek_offset : 0)
    );

    if (!isActive && !opt) {
      return { position: 0, duration: 0, isActive: false };
    }

    let position = 0;
    const startedAtMs = (opt && opt.startedAt) || (srv && srv.started_at ? srv.started_at * 1000 : 0);
    const recentActionMs = (opt && opt.actionWallMs) || 0;

    // Immediately after track start or seek (< 5s), use local wall-clock calculation so Cast state lag doesn't jump
    if (recentActionMs > 0 && (Date.now() - recentActionMs) < 5000 && startedAtMs > 0 && stateStr !== 'paused') {
      position = seekOffset + Math.max(0, (Date.now() - startedAtMs) / 1000);
    } else if (st && st.attributes && typeof st.attributes.media_position === 'number') {
      let castPos = Number(st.attributes.media_position) || 0;
      if (stateStr === 'playing' && st.attributes.media_position_updated_at) {
        const uMs = Date.parse(st.attributes.media_position_updated_at);
        if (!Number.isNaN(uMs)) {
          castPos += Math.max(0, (Date.now() - uMs) / 1000);
        }
      }
      position = seekOffset + castPos;
    } else if (startedAtMs > 0 && stateStr === 'playing') {
      position = seekOffset + Math.max(0, (Date.now() - startedAtMs) / 1000);
    } else {
      position = seekOffset;
    }

    const clamped = duration > 0 ? Math.min(duration, Math.max(0, position)) : Math.max(0, position);
    return { position: clamped, duration, isActive: true };
  }

  // Updates seek slider, progress fill CSS variable, and timestamps in-place each second (paused during drag).
  _tickProgress() {
    if (!this.shadowRoot || this._isDraggingSeek) return;
    const slider = this.shadowRoot.getElementById('npSeekSlider');
    const elapsedEl = this.shadowRoot.getElementById('npElapsed');
    const durEl = this.shadowRoot.getElementById('npDuration');
    if (!slider || !elapsedEl || !durEl) return;

    const info = this._getEffectiveTargetInfo();
    const { position, duration, isActive } = this._getCurrentPlaybackTime({ id: info.metaKey, entityId: info.entityId });
    const maxDur = Math.max(1, Math.round(duration || 210));
    const curVal = isActive ? Math.min(maxDur, Math.round(position)) : 0;
    const pct = isActive && maxDur > 0 ? Math.min(100, Math.max(0, (curVal / maxDur) * 100)) : 0;

    slider.max = String(maxDur);
    slider.value = String(curVal);
    slider.disabled = !isActive;
    slider.style.setProperty('--seek-pct', `${pct.toFixed(1)}%`);

    elapsedEl.textContent = isActive ? this._formatTime(curVal) : '0:00';
    durEl.textContent = isActive && duration > 0 ? this._formatTime(maxDur) : '0:00';
  }

  // Optimistically updates local timestamps and invokes backend seek_cast, reconciling native seek vs. stream offset.
  async _seekToPosition(newSec) {
    const info = this._getEffectiveTargetInfo();
    const { duration, isActive } = this._getCurrentPlaybackTime({ id: info.metaKey, entityId: info.entityId });
    if (!isActive) return;

    const clampedSec = Math.max(0, Math.min(Math.max(1, (duration || 210) - 1), Math.round(newSec)));
    const srv = this._serverActiveTracks && this._serverActiveTracks[info.entityId];
    if (srv) {
      srv.seek_offset = 0;
      srv.started_at = (Date.now() / 1000) - clampedSec;
    }
    if (!this._lastPlayedMeta[info.metaKey]) {
      const resolved = this._getResolvedTrackForEntity(info.entityId, info.metaKey) || {};
      this._lastPlayedMeta[info.metaKey] = {
        title: resolved.title || '',
        artist: resolved.artist || '',
        thumb: resolved.thumb || '',
        playlistName: resolved.playlistName || '',
        duration: duration || 210,
        service: this._activeService,
        expires: Date.now() + 180000
      };
    }
    this._lastPlayedMeta[info.metaKey].seekOffset = 0;
    this._lastPlayedMeta[info.metaKey].startedAt = Date.now() - (clampedSec * 1000);
    this._lastPlayedMeta[info.metaKey].actionWallMs = Date.now();
    this._lastPlayedMeta[info.metaKey].expires = Date.now() + 180000;
    this._tickProgress();

    this._showToast(`⏩ Seeking to ${this._formatTime(clampedSec)}...`);
    try {
      const data = await this._apiGet('seek_cast', {
        entity_id: info.entityId,
        entity_ids: info.entityIds.join(','),
        position: String(clampedSec)
      });
      if (data && data.ok) {
        const isNative = Boolean(data.native_seek);
        for (const eid of info.entityIds) {
          if (this._serverActiveTracks && this._serverActiveTracks[eid]) {
            this._serverActiveTracks[eid].seek_offset = isNative ? 0 : clampedSec;
            this._serverActiveTracks[eid].started_at = isNative ? ((Date.now() / 1000) - clampedSec) : (Date.now() / 1000);
          }
        }
        if (this._lastPlayedMeta[info.metaKey]) {
          this._lastPlayedMeta[info.metaKey].seekOffset = isNative ? 0 : clampedSec;
          this._lastPlayedMeta[info.metaKey].startedAt = isNative ? (Date.now() - (clampedSec * 1000)) : Date.now();
          this._lastPlayedMeta[info.metaKey].actionWallMs = Date.now();
        }
        this._tickProgress();
      }
    } catch (e) {}
  }

  _resolveActiveEntityIds(entityId) {
    if (!this._hass || !entityId) return [entityId].filter(Boolean);
    const st = this._hass.states[entityId];
    if (st && st.state !== 'unavailable') return [entityId];
    const grp = this._targets.find((t) => t.entityId === entityId && t.category === 'groups');
    if (grp) {
      const members = this._getGroupMembers(grp);
      const avail = members.filter((m) => this._hass.states[m] && this._hass.states[m].state !== 'unavailable');
      if (avail.length > 0) return avail;
    }
    return [entityId];
  }

  // Routes next/prev to queue stepping, stop to stop_cast, and idle play/pause to fallback playback before HA services.
  _transportCommand(cmd) {
    if (!this._hass) return;
    if (cmd === 'media_next_track') {
      void this._stepQueue('next');
      return;
    }
    if (cmd === 'media_previous_track') {
      void this._stepQueue('prev');
      return;
    }

    const info = this._getEffectiveTargetInfo();
    if (cmd === 'media_stop') {
      this._apiGet('stop_cast', {
        entity_id: info.entityId,
        entity_ids: info.entityIds.join(',')
      }).catch(() => {});
      delete this._lastPlayedMeta[info.metaKey];
      for (const eid of info.entityIds) {
        delete this._serverActiveTracks[eid];
      }
      this._showToast(`⏹ Stopped playback on ${info.shortName}`);
      this._lastSignature = '';
      this._updateUI();
      return;
    }

    const effIds = info.isCustomMulti
      ? info.entityIds.filter((id) => this._hass.states[id] && this._hass.states[id].state !== 'unavailable')
      : this._resolveActiveEntityIds(info.entityId);
    const finalIds = effIds.length > 0 ? effIds : info.entityIds;
    const anyPlayingOrPaused = finalIds.some((id) => {
      const s = this._hass.states[id] && this._hass.states[id].state;
      return s === 'playing' || s === 'paused' || s === 'buffering';
    });

    if (cmd === 'media_play_pause' && !anyPlayingOrPaused) {
      const fallbackItem = this._lastPlayedItem || this._favorites[0] || (this._curatedPlaylists[this._activeService] && this._curatedPlaylists[this._activeService][0]);
      if (fallbackItem) {
        void this._playMusicItem(fallbackItem);
        return;
      }
    }

    this._hass.callService('media_player', cmd, {
      entity_id: finalIds.length > 1 ? finalIds : finalIds[0]
    });
  }

  // === Group & Per-Room Volume Control ===

  _getGroupMembers(grp) {
    if (!grp) return [];
    const live = this._liveGroupMembers && this._liveGroupMembers[grp.entityId];
    if (Array.isArray(live) && live.length > 0) return live;
    return Array.isArray(grp.members) ? grp.members : [];
  }

  // Resolves display volume: optimistic lock -> active group attribute (or online member average) -> HA state -> polled cache.
  _getDisplayVolumePct(entityId) {
    const now = Date.now();
    const opt = this._optimisticVolumes && this._optimisticVolumes[entityId];
    if (opt && now < opt.expires) return opt.pct;

    const devVols = this._deviceVolumes || {};
    const st = this._hass && this._hass.states[entityId];
    const grp = this._targets.find((t) => t.entityId === entityId && t.category === 'groups');

    // For a speaker group, use its live Cast volume ONLY when the group entity itself is online & active;
    // otherwise compute the live average across its online member speakers so the overall slider ALWAYS reflects real volume!
    if (grp) {
      if (st && st.state !== 'unavailable' && (st.state === 'playing' || st.state === 'paused') && st.attributes && typeof st.attributes.volume_level === 'number') {
        return Math.round(st.attributes.volume_level * 100);
      }
      const members = this._getGroupMembers(grp);
      const memVols = [];
      for (const m of members) {
        const mOpt = this._optimisticVolumes && this._optimisticVolumes[m];
        if (mOpt && now < mOpt.expires) {
          memVols.push(mOpt.pct);
          continue;
        }
        const ms = this._hass && this._hass.states[m];
        if (ms && ms.state === 'unavailable') continue;
        if (ms && ms.attributes && typeof ms.attributes.volume_level === 'number') {
          memVols.push(Math.round(ms.attributes.volume_level * 100));
        } else if (typeof devVols[m] === 'number') {
          memVols.push(devVols[m]);
        }
      }
      if (memVols.length > 0) {
        return Math.round(memVols.reduce((a, b) => a + b, 0) / memVols.length);
      }
    }

    if (st && st.attributes && typeof st.attributes.volume_level === 'number') {
      return Math.round(st.attributes.volume_level * 100);
    }
    if (typeof devVols[entityId] === 'number') return devVols[entityId];
    return 35;
  }

  _getMasterVolumePct(info = this._getEffectiveTargetInfo()) {
    if (info && info.isCustomMulti && info.speakerEntityIds.length > 0) {
      const vols = info.speakerEntityIds.map((eid) => this._getDisplayVolumePct(eid));
      return Math.round(vols.reduce((a, b) => a + b, 0) / vols.length);
    }
    return this._getDisplayVolumePct(info.entityId);
  }

  // Updates master and room-mixer sliders in-place (<1ms) to keep rapid +/- repeats and drags stutter-free.
  _syncVolumeDOM() {
    if (!this.shadowRoot || !this._hass) return;
    const info = this._getEffectiveTargetInfo();
    const volPct = this._getMasterVolumePct(info);
    const mSlider = this.shadowRoot.getElementById('masterVolSlider');
    const mPct = this.shadowRoot.getElementById('masterVolPct');
    if (mSlider) mSlider.value = volPct;
    if (mPct) mPct.textContent = `${volPct}%`;

    this.shadowRoot.querySelectorAll('.room-mixer-row[data-vol-entity]').forEach((row) => {
      const eid = row.getAttribute('data-vol-entity');
      if (!eid) return;
      const rVol = this._getDisplayVolumePct(eid);
      const sl = row.querySelector('input');
      const pctEl = row.querySelector('.vol-pct');
      if (sl) sl.value = rVol;
      if (pctEl) pctEl.textContent = `${rVol}%`;
    });
  }

  _adjustMasterVolume(delta) {
    if (!this._hass) return;
    const info = this._getEffectiveTargetInfo();
    const curPct = this._getMasterVolumePct(info);
    const nextPct = Math.max(0, Math.min(100, curPct + delta * 5));
    if (info.isCustomMulti) {
      this._setMultiVolume(info.speakerEntityIds, nextPct, 120);
    } else {
      this._setVolume(info.entityId, nextPct, 120);
    }
  }

  _setMultiVolume(entityIds, pct, debounceMs = 0) {
    if (!this._hass || !Array.isArray(entityIds) || !entityIds.length) return;
    const clamped = Math.max(0, Math.min(100, Math.round(Number(pct))));
    const level = clamped / 100;
    const now = Date.now();
    this._optimisticVolumes = this._optimisticVolumes || {};
    this._volCommitTimers = this._volCommitTimers || {};
    for (const eid of entityIds) {
      this._optimisticVolumes[eid] = { pct: clamped, expires: now + 7000 };
    }
    this._syncVolumeDOM();
    if (this._hass) {
      this._lastSignature = this._computeSignature(this._hass);
    }
    const timerKey = '__multi__';
    if (this._volCommitTimers[timerKey]) {
      clearTimeout(this._volCommitTimers[timerKey]);
      delete this._volCommitTimers[timerKey];
    }
    const commit = () => {
      const online = entityIds.filter((m) => this._hass.states[m] && this._hass.states[m].state !== 'unavailable');
      const finalList = online.length > 0 ? online : entityIds;
      this._hass.callService('media_player', 'volume_set', {
        entity_id: finalList.length > 1 ? finalList : finalList[0],
        volume_level: level
      });
    };
    if (debounceMs > 0) {
      this._volCommitTimers[timerKey] = setTimeout(() => {
        delete this._volCommitTimers[timerKey];
        commit();
      }, debounceMs);
    } else {
      commit();
    }
  }

  _adjustVolume(entityId, delta) {
    if (!this._hass || !entityId) return;
    const curPct = this._getDisplayVolumePct(entityId);
    const nextPct = Math.max(0, Math.min(100, curPct + delta * 5));
    this._setVolume(entityId, nextPct, 120);
  }

  _commitVolumeService(entityId, level) {
    if (!this._hass || !entityId) return;
    const grp = this._targets.find((t) => t.entityId === entityId && t.category === 'groups');
    if (grp) {
      const members = this._getGroupMembers(grp);
      const onlineMembers = members.filter((m) => this._hass.states[m] && this._hass.states[m].state !== 'unavailable');
      const grpSt = this._hass.states[entityId];
      const targetsToSet = [];
      if (grpSt && grpSt.state !== 'unavailable') {
        targetsToSet.push(entityId);
      }
      for (const m of onlineMembers) {
        if (!targetsToSet.includes(m)) targetsToSet.push(m);
      }
      if (targetsToSet.length > 0) {
        this._hass.callService('media_player', 'volume_set', {
          entity_id: targetsToSet.length > 1 ? targetsToSet : targetsToSet[0],
          volume_level: level
        });
      }
    } else {
      this._hass.callService('media_player', 'volume_set', {
        entity_id: entityId,
        volume_level: level
      });
    }
  }

  // Sets a 7s optimistic volume lock (propagating to group members or clearing parent group locks) and commits debounced HA volume_set.
  _setVolume(entityId, pct, debounceMs = 0) {
    if (!this._hass || !entityId) return;
    const clamped = Math.max(0, Math.min(100, Math.round(Number(pct))));
    const level = clamped / 100;
    const now = Date.now();
    this._optimisticVolumes = this._optimisticVolumes || {};
    this._volCommitTimers = this._volCommitTimers || {};
    this._optimisticVolumes[entityId] = { pct: clamped, expires: now + 7000 };

    const grp = this._targets.find((t) => t.entityId === entityId && t.category === 'groups');
    if (grp) {
      const members = this._getGroupMembers(grp);
      const onlineMembers = members.filter((m) => this._hass.states[m] && this._hass.states[m].state !== 'unavailable');
      onlineMembers.forEach((m) => {
        this._optimisticVolumes[m] = { pct: clamped, expires: now + 7000 };
      });
    } else {
      // Updating an individual room speaker clears stale group optimistic locks so the master average reflects it right away
      for (const g of this._targets) {
        if (g.category === 'groups' && this._getGroupMembers(g).includes(entityId)) {
          delete this._optimisticVolumes[g.entityId];
        }
      }
    }

    // Instant <0.1ms in-place slider & percentage update (no full DOM rebuild!)
    this._syncVolumeDOM();
    if (this._hass) {
      this._lastSignature = this._computeSignature(this._hass);
    }

    if (this._volCommitTimers[entityId]) {
      clearTimeout(this._volCommitTimers[entityId]);
      delete this._volCommitTimers[entityId];
    }
    if (debounceMs > 0) {
      this._volCommitTimers[entityId] = setTimeout(() => {
        delete this._volCommitTimers[entityId];
        this._commitVolumeService(entityId, level);
      }, debounceMs);
    } else {
      this._commitVolumeService(entityId, level);
    }
  }

  _toggleMute(entityIdOrList) {
    if (!this._hass || !entityIdOrList) return;
    const effIds = Array.isArray(entityIdOrList)
      ? entityIdOrList
      : this._resolveActiveEntityIds(entityIdOrList);
    const st = this._hass.states[effIds[0]] || (typeof entityIdOrList === 'string' ? this._hass.states[entityIdOrList] : null);
    const muted = Boolean(st && st.attributes && st.attributes.is_volume_muted);
    this._hass.callService('media_player', 'volume_mute', {
      entity_id: effIds.length > 1 ? effIds : effIds[0],
      is_volume_muted: !muted
    });
  }

  // === Shadow DOM Skeleton, Event Wiring & Search Modal CSS ===

  _renderSkeleton() {
    this.shadowRoot.innerHTML = `
      <style>
        :host {
          display: block;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          user-select: none;
          -webkit-user-select: none;
          padding: clamp(4px, 1.4vw, 6px);
          box-sizing: border-box;
        }

        .music-shell {
          width: 100%;
          max-width: 460px;
          margin: 0 auto;
          background: linear-gradient(160deg, #131722 0%, #0b0e16 55%, #07090e 100%);
          border-radius: clamp(22px, 5.5vw, 28px);
          padding: clamp(10px, 1.8vh, 14px) clamp(10px, 3vw, 14px) clamp(14px, 2.2vh, 20px);
          color: #f8fafc;
          box-shadow:
            0 20px 50px rgba(0, 0, 0, 0.7),
            inset 0 1px 1px rgba(255, 255, 255, 0.12),
            0 0 0 1px rgba(255, 255, 255, 0.06);
          position: relative;
          overflow: hidden;
          box-sizing: border-box;
          display: grid;
          grid-template-columns: 1fr;
          grid-template-areas:
            "header"
            "player"
            "content";
          gap: clamp(10px, 1.5vh, 14px);
          transition: max-width 0.25s ease;
        }

        .zone-header  { grid-area: header; min-width: 0; }
        .zone-player  { grid-area: player; min-width: 0; }
        .zone-content { grid-area: content; min-width: 0; }

        /* Wide / Tablet / Desktop Layout */
        .music-shell.mode-wide {
          max-width: 980px;
          padding: 20px 22px;
          grid-template-columns: 400px 1fr;
          grid-template-areas:
            "header  header"
            "player  content";
          column-gap: 20px;
          row-gap: 16px;
          align-items: start;
        }

        .music-shell.mode-phone-landscape {
          max-width: 100%;
          border-radius: 22px;
          padding: 12px 14px;
          grid-template-columns: 1fr 1.15fr;
          grid-template-areas:
            "header  header"
            "player  content";
          column-gap: 14px;
          row-gap: 10px;
          align-items: start;
        }

        /* Compact 1-Row Top Bar: Service Toggle + Search Pop-Up Button */
        .top-bar {
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .service-pills {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 4px;
          background: rgba(255, 255, 255, 0.045);
          padding: 4px;
          border-radius: 16px;
          border: 1px solid rgba(255, 255, 255, 0.08);
          flex-shrink: 0;
        }
        .service-pill {
          appearance: none;
          border: none;
          background: transparent;
          color: #94a3b8;
          font-size: clamp(11px, 3vw, 12.5px);
          font-weight: 800;
          padding: 8px clamp(8px, 2.5vw, 12px);
          border-radius: 12px;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          transition: all 0.18s ease;
        }
        .service-pill svg {
          width: 16px;
          height: 16px;
          fill: currentColor;
        }
        .service-pill.active-spotify {
          background: linear-gradient(135deg, rgba(29, 185, 84, 0.28), rgba(16, 185, 129, 0.18));
          color: #4ade80;
          box-shadow: inset 0 0 0 1px rgba(29, 185, 84, 0.55);
        }
        .service-pill.active-youtube {
          background: linear-gradient(135deg, rgba(255, 0, 51, 0.28), rgba(225, 29, 72, 0.18));
          color: #fb7185;
          box-shadow: inset 0 0 0 1px rgba(255, 0, 51, 0.55);
        }

        .search-trigger-btn {
          flex: 1;
          min-width: 0;
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.11);
          background: rgba(255, 255, 255, 0.05);
          border-radius: 16px;
          padding: 10px 12px;
          color: #94a3b8;
          font-size: 12.5px;
          font-weight: 600;
          cursor: pointer;
          display: flex;
          align-items: center;
          gap: 8px;
          text-align: left;
          transition: background 0.15s ease, border-color 0.15s ease;
        }
        .search-trigger-btn:hover {
          background: rgba(255, 255, 255, 0.08);
          border-color: rgba(56, 189, 248, 0.45);
          color: #e2e8f0;
        }
        .search-trigger-btn svg {
          width: 16px;
          height: 16px;
          fill: #38bdf8;
          flex-shrink: 0;
        }
        .search-trigger-text {
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .top-explicit-btn {
          appearance: none;
          border: 1px solid rgba(245, 158, 11, 0.45);
          background: rgba(245, 158, 11, 0.14);
          color: #fbbf24;
          border-radius: 15px;
          padding: 9px 11px;
          font-size: 11.5px;
          font-weight: 800;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 5px;
          flex-shrink: 0;
          white-space: nowrap;
          transition: all 0.16s ease;
        }
        .top-explicit-btn.clean-active {
          border-color: rgba(16, 185, 129, 0.55);
          background: rgba(16, 185, 129, 0.18);
          color: #34d399;
        }
        .top-explicit-btn .e-box {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 16px;
          height: 16px;
          border-radius: 4px;
          font-size: 10px;
          font-weight: 900;
          background: rgba(245, 158, 11, 0.28);
          color: #fef3c7;
        }
        .top-explicit-btn.clean-active .e-box {
          background: rgba(16, 185, 129, 0.28);
          color: #d1fae5;
          text-decoration: line-through;
        }

        /* Streamlined Now Playing + Integrated Speaker Selector Card */
        .now-playing-card {
          background: rgba(10, 13, 20, 0.86);
          border: 1px solid rgba(255, 255, 255, 0.09);
          border-radius: 22px;
          padding: clamp(10px, 2.8vw, 14px);
          box-shadow: inset 0 2px 12px rgba(0, 0, 0, 0.55);
          display: flex;
          flex-direction: column;
          gap: clamp(8px, 1.3vh, 11px);
        }
        .np-top {
          display: flex;
          align-items: center;
          gap: clamp(9px, 2.5vw, 12px);
        }
        .np-art {
          width: clamp(54px, 14vw, 68px);
          height: clamp(54px, 14vw, 68px);
          border-radius: 15px;
          background: linear-gradient(135deg, #1e293b 0%, #0f172a 100%);
          border: 1px solid rgba(255, 255, 255, 0.14);
          display: flex;
          align-items: center;
          justify-content: center;
          overflow: hidden;
          flex-shrink: 0;
          box-shadow: 0 6px 18px rgba(0, 0, 0, 0.5);
        }
        .np-art img {
          width: 100%;
          height: 100%;
          object-fit: cover;
        }
        .np-art svg {
          width: 30px;
          height: 30px;
          fill: #38bdf8;
        }
        .np-meta {
          min-width: 0;
          flex: 1;
        }
        .np-badges {
          display: flex;
          align-items: center;
          gap: 5px;
          margin-bottom: 4px;
          flex-wrap: wrap;
        }
        .np-target-badge {
          font-size: 10px;
          font-weight: 800;
          padding: 2px 8px;
          border-radius: 99px;
          background: rgba(56, 189, 248, 0.18);
          color: #38bdf8;
          border: 1px solid rgba(56, 189, 248, 0.4);
          text-transform: uppercase;
          letter-spacing: 0.04em;
        }
        .np-playlist-badge {
          font-size: 9.5px;
          font-weight: 800;
          padding: 2px 7px;
          border-radius: 99px;
          background: rgba(168, 85, 247, 0.2);
          color: #d8b4fe;
          border: 1px solid rgba(168, 85, 247, 0.4);
          text-transform: uppercase;
          letter-spacing: 0.03em;
          display: none;
        }
        .clean-filter-pill {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.14);
          background: rgba(255, 255, 255, 0.05);
          color: #94a3b8;
          font-size: 9.5px;
          font-weight: 800;
          padding: 2px 8px;
          border-radius: 99px;
          cursor: pointer;
          text-transform: uppercase;
          letter-spacing: 0.03em;
          transition: all 0.15s ease;
        }
        .clean-filter-pill.active {
          background: rgba(16, 185, 129, 0.2);
          color: #34d399;
          border-color: rgba(16, 185, 129, 0.5);
        }
        .np-title-viewport {
          width: 100%;
          overflow: hidden;
          position: relative;
        }
        .np-title {
          display: inline-block;
          font-size: 16px;
          font-weight: 800;
          color: #ffffff;
          white-space: nowrap;
          line-height: 1.25;
          will-change: transform;
        }
        .np-title.scrolling,
        .result-title.scrolling {
          animation: npTitleMarquee var(--marquee-duration, 9s) ease-in-out infinite;
        }
        @keyframes npTitleMarquee {
          0%, 20% { transform: translateX(0); }
          70%, 86% { transform: translateX(var(--marquee-offset, -60px)); }
          100% { transform: translateX(0); }
        }
        .np-artist {
          font-size: 13px;
          font-weight: 600;
          color: #93c5fd;
          margin-top: 2px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .np-top-actions {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-shrink: 0;
        }
        .np-explicit-btn {
          appearance: none;
          border: 1px solid rgba(245, 158, 11, 0.45);
          background: rgba(245, 158, 11, 0.14);
          color: #fbbf24;
          height: 36px;
          padding: 0 9px;
          border-radius: 11px;
          font-size: 11px;
          font-weight: 800;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          flex-shrink: 0;
          transition: all 0.15s ease;
        }
        .np-explicit-btn.clean-active {
          border-color: rgba(16, 185, 129, 0.55);
          background: rgba(16, 185, 129, 0.18);
          color: #34d399;
        }
        .np-explicit-btn .e-box {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 16px;
          height: 16px;
          border-radius: 4px;
          font-size: 10px;
          font-weight: 900;
          background: rgba(245, 158, 11, 0.28);
          color: #fef3c7;
        }
        .np-explicit-btn.clean-active .e-box {
          background: rgba(16, 185, 129, 0.28);
          color: #d1fae5;
          text-decoration: line-through;
        }
        .np-fav-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.12);
          background: rgba(255, 255, 255, 0.05);
          color: #94a3b8;
          width: 36px;
          height: 36px;
          border-radius: 11px;
          font-size: 17px;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          transition: all 0.15s ease;
        }
        .np-fav-btn.favorited {
          color: #facc15;
          border-color: rgba(250, 204, 21, 0.55);
          background: rgba(250, 204, 21, 0.16);
        }

        /* Song Progress Bar / Time Slider Row */
        .np-progress-row {
          display: flex;
          align-items: center;
          gap: 7px;
          padding: 2px 2px 0;
        }
        .seek-skip-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.1);
          background: rgba(255, 255, 255, 0.045);
          color: #cbd5e1;
          font-size: 10px;
          font-weight: 800;
          padding: 4px 7px;
          border-radius: 8px;
          cursor: pointer;
          flex-shrink: 0;
          transition: transform 0.1s ease, background 0.15s ease;
        }
        .seek-skip-btn:active {
          transform: scale(0.92);
          background: rgba(56, 189, 248, 0.2);
        }
        .np-time-label {
          font-size: 11px;
          font-weight: 700;
          font-variant-numeric: tabular-nums;
          color: #94a3b8;
          min-width: 28px;
          flex-shrink: 0;
        }
        .np-time-label.right {
          text-align: right;
        }
        .np-seek-slider {
          flex: 1;
          min-width: 60px;
          -webkit-appearance: none;
          appearance: none;
          height: 6px;
          border-radius: 99px;
          background: linear-gradient(
            90deg,
            #38bdf8 0%,
            #38bdf8 var(--seek-pct, 0%),
            rgba(255, 255, 255, 0.14) var(--seek-pct, 0%),
            rgba(255, 255, 255, 0.14) 100%
          );
          outline: none;
          cursor: pointer;
        }
        .np-seek-slider:disabled {
          opacity: 0.45;
          cursor: default;
        }
        .np-seek-slider::-webkit-slider-thumb {
          -webkit-appearance: none;
          appearance: none;
          width: 14px;
          height: 14px;
          border-radius: 50%;
          background: #ffffff;
          border: 2px solid #38bdf8;
          cursor: pointer;
          box-shadow: 0 0 8px rgba(56, 189, 248, 0.8);
        }

        /* Full-Width Transport Row + Full-Width Volume Slider Row */
        .np-controls-row {
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .np-transport {
          display: grid;
          grid-template-columns: repeat(5, 1fr);
          gap: 7px;
          width: 100%;
        }
        .np-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.09);
          background: linear-gradient(180deg, #232838 0%, #171a24 100%);
          color: #f1f5f9;
          border-radius: 12px;
          width: 100%;
          height: 36px;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: transform 0.12s ease;
        }
        .np-btn.play-primary {
          background: linear-gradient(135deg, rgba(56, 189, 248, 0.3), rgba(99, 102, 241, 0.3));
          border-color: rgba(56, 189, 248, 0.55);
          color: #ffffff;
        }
        .np-btn.shuffle-active {
          background: linear-gradient(135deg, rgba(16, 185, 129, 0.28), rgba(56, 189, 248, 0.22));
          border-color: rgba(52, 211, 153, 0.65);
          color: #34d399;
          box-shadow: 0 0 10px rgba(16, 185, 129, 0.25);
        }
        .np-btn:active {
          transform: scale(0.92);
        }
        .np-btn svg {
          width: 18px;
          height: 18px;
          fill: currentColor;
        }

        .vol-inline-box {
          width: 100%;
          box-sizing: border-box;
          display: flex;
          align-items: center;
          gap: 8px;
          background: rgba(255, 255, 255, 0.035);
          border: 1px solid rgba(255, 255, 255, 0.07);
          border-radius: 13px;
          padding: 6px 10px;
        }
        .vol-step-mini {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.12);
          background: rgba(255, 255, 255, 0.06);
          color: #e2e8f0;
          width: 30px;
          height: 30px;
          border-radius: 9px;
          font-size: 15px;
          font-weight: 800;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          touch-action: manipulation;
          -webkit-tap-highlight-color: transparent;
          user-select: none;
          -webkit-user-select: none;
          transition: transform 0.06s ease, background 0.08s ease;
        }
        .vol-step-mini:active {
          transform: scale(0.9);
          background: rgba(56, 189, 248, 0.28);
          border-color: rgba(56, 189, 248, 0.55);
        }
        .vol-mute-btn {
          appearance: none;
          border: none;
          background: transparent;
          color: #cbd5e1;
          font-size: 15px;
          padding: 2px;
          cursor: pointer;
          flex-shrink: 0;
        }
        .vol-slider {
          flex: 1;
          min-width: 120px;
          -webkit-appearance: none;
          appearance: none;
          height: 6px;
          border-radius: 99px;
          background: rgba(255, 255, 255, 0.16);
          outline: none;
        }
        .vol-slider::-webkit-slider-thumb {
          -webkit-appearance: none;
          appearance: none;
          width: 18px;
          height: 18px;
          border-radius: 50%;
          background: #38bdf8;
          cursor: pointer;
          box-shadow: 0 0 8px rgba(56, 189, 248, 0.65);
        }
        .vol-pct {
          font-size: 11.5px;
          font-weight: 800;
          color: #cbd5e1;
          width: 34px;
          text-align: right;
          flex-shrink: 0;
        }

        /* Integrated Output Speaker Selector (4 Group Pills + Expandable Room Drawer) */
        .output-strip {
          border-top: 1px solid rgba(255, 255, 255, 0.07);
          padding-top: 10px;
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .output-strip-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          font-size: 10.5px;
          font-weight: 700;
          color: #94a3b8;
          text-transform: uppercase;
          letter-spacing: 0.06em;
        }
        .rooms-drawer-toggle {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.1);
          background: rgba(255, 255, 255, 0.04);
          color: #38bdf8;
          font-size: 10.5px;
          font-weight: 700;
          padding: 4px 9px;
          border-radius: 99px;
          cursor: pointer;
        }
        .group-pills-row {
          display: grid;
          grid-template-columns: repeat(4, 1fr);
          gap: 4px;
        }
        .group-pill {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.08);
          background: rgba(255, 255, 255, 0.035);
          color: #cbd5e1;
          border-radius: 12px;
          padding: 7px 6px;
          font-size: clamp(9.5px, 2.7vw, 11px);
          font-weight: 700;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 3px;
          text-align: center;
          line-height: 1.2;
          white-space: normal;
          overflow-wrap: anywhere;
          min-width: 0;
          transition: all 0.15s ease;
        }
        .group-pill.active {
          background: linear-gradient(135deg, rgba(56, 189, 248, 0.22), rgba(99, 102, 241, 0.18));
          border-color: rgba(56, 189, 248, 0.65);
          color: #ffffff;
          box-shadow: 0 0 12px rgba(56, 189, 248, 0.18);
        }
        .group-pill.partial {
          border-color: rgba(56, 189, 248, 0.35);
          background: rgba(56, 189, 248, 0.08);
          color: #e0f2fe;
        }
        .group-pill-dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: #4ade80;
          box-shadow: 0 0 6px #4ade80;
          flex-shrink: 0;
        }

        /* Inline Multi-Select Individual Speaker Chips Under Active Group */
        .group-members-bar {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 5px;
          padding: 6px 8px;
          border-radius: 13px;
          background: rgba(255, 255, 255, 0.03);
          border: 1px solid rgba(255, 255, 255, 0.065);
        }
        .group-members-label {
          font-size: 9.5px;
          font-weight: 800;
          color: #64748b;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          width: 100%;
          display: flex;
          align-items: center;
          justify-content: space-between;
          margin-bottom: 1px;
        }
        .group-members-reset {
          appearance: none;
          border: none;
          background: transparent;
          color: #38bdf8;
          font-size: 9.5px;
          font-weight: 800;
          cursor: pointer;
          padding: 0 2px;
        }
        .member-chip {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.1);
          background: rgba(255, 255, 255, 0.035);
          color: #94a3b8;
          border-radius: 99px;
          padding: 4px 9px 4px 7px;
          font-size: 10.5px;
          font-weight: 700;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 5px;
          line-height: 1.15;
          transition: all 0.14s ease;
        }
        .member-chip:active {
          transform: scale(0.95);
        }
        .member-chip.checked {
          background: rgba(56, 189, 248, 0.18);
          border-color: rgba(56, 189, 248, 0.58);
          color: #e0f2fe;
        }
        .member-chip-box {
          width: 13px;
          height: 13px;
          border-radius: 4px;
          border: 1.5px solid rgba(148, 163, 184, 0.55);
          display: inline-flex;
          align-items: center;
          justify-content: center;
          font-size: 9px;
          font-weight: 900;
          line-height: 1;
          flex-shrink: 0;
        }
        .member-chip.checked .member-chip-box {
          background: #38bdf8;
          border-color: #38bdf8;
          color: #082f49;
        }

        /* Collapsible Individual Rooms & Per-Room Volume Mixer Drawer */
        .rooms-drawer {
          display: none;
          flex-direction: column;
          gap: 6px;
          background: rgba(0, 0, 0, 0.28);
          border: 1px solid rgba(255, 255, 255, 0.06);
          border-radius: 14px;
          padding: 8px 10px;
          margin-top: 2px;
        }
        .rooms-drawer.open {
          display: flex;
        }
        .room-mixer-row {
          display: flex;
          align-items: center;
          gap: 6px;
        }
        .room-check-btn {
          appearance: none;
          border: 1.5px solid rgba(148, 163, 184, 0.45);
          background: rgba(255, 255, 255, 0.04);
          color: transparent;
          width: 24px;
          height: 24px;
          border-radius: 7px;
          font-size: 12px;
          font-weight: 900;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          transition: all 0.14s ease;
        }
        .room-check-btn.checked {
          background: rgba(56, 189, 248, 0.25);
          border-color: #38bdf8;
          color: #38bdf8;
        }
        .room-select-btn {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.08);
          background: rgba(255, 255, 255, 0.04);
          color: #e2e8f0;
          border-radius: 9px;
          padding: 5px 8px;
          font-size: 11px;
          font-weight: 700;
          min-width: 112px;
          width: auto;
          max-width: 155px;
          text-align: left;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-shrink: 0;
          line-height: 1.2;
          white-space: normal;
          overflow-wrap: anywhere;
        }
        .room-select-btn.active {
          background: rgba(56, 189, 248, 0.22);
          border-color: rgba(56, 189, 248, 0.6);
          color: #38bdf8;
        }

        /* Section Header */
        .section-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          font-size: 10.5px;
          font-weight: 800;
          text-transform: uppercase;
          letter-spacing: 0.08em;
          color: #64748b;
          margin: 0 2px 6px;
        }

        /* Horizontal Swipeable Favorites Carousel (Prevents Vertical Scroll Fest!) */
        .fav-expand-btn {
          appearance: none;
          border: 1px solid rgba(250, 204, 21, 0.28);
          background: rgba(250, 204, 21, 0.08);
          color: #facc15;
          font-size: 10px;
          font-weight: 700;
          padding: 3px 9px;
          border-radius: 99px;
          cursor: pointer;
          text-transform: none;
          letter-spacing: 0.02em;
        }
        .favorites-grid {
          display: flex;
          gap: 8px;
          overflow-x: auto;
          scroll-snap-type: x mandatory;
          -webkit-overflow-scrolling: touch;
          scrollbar-width: none;
          padding-bottom: 3px;
          margin-bottom: 12px;
        }
        .favorites-grid::-webkit-scrollbar {
          display: none;
        }
        .favorites-grid.expanded {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          overflow-x: visible;
        }
        .music-shell.mode-wide .favorites-grid.expanded {
          grid-template-columns: repeat(3, minmax(0, 1fr));
        }
        .fav-card {
          flex: 0 0 185px;
          scroll-snap-align: start;
          box-sizing: border-box;
          border: 1px solid rgba(250, 204, 21, 0.26);
          background: linear-gradient(135deg, rgba(250, 204, 21, 0.09), rgba(255, 255, 255, 0.025));
          border-radius: 14px;
          padding: 7px 9px;
          display: flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
          cursor: pointer;
          transition: transform 0.12s ease, border-color 0.15s ease;
        }
        .favorites-grid.expanded .fav-card {
          flex: initial;
          width: 100%;
        }
        .fav-card:hover {
          border-color: rgba(250, 204, 21, 0.55);
        }
        .fav-card:active {
          transform: scale(0.96);
        }
        .fav-thumb-box {
          width: 34px;
          height: 34px;
          border-radius: 9px;
          background: rgba(250, 204, 21, 0.16);
          flex-shrink: 0;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 15px;
          color: #facc15;
          overflow: hidden;
        }
        .fav-thumb-box img {
          width: 100%;
          height: 100%;
          object-fit: cover;
        }
        .fav-text {
          min-width: 0;
          flex: 1;
        }
        .fav-title {
          font-size: 12px;
          font-weight: 800;
          color: #f8fafc;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .fav-artist {
          font-size: 10px;
          color: #94a3b8;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .fav-remove-btn {
          appearance: none;
          border: none;
          background: transparent;
          color: #facc15;
          font-size: 14px;
          padding: 2px;
          cursor: pointer;
          flex-shrink: 0;
        }

        /* Music Assistant Library Carousel / Grid */
        .ma-status-pill {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          font-size: 9px;
          font-weight: 800;
          padding: 2px 7px;
          border-radius: 99px;
          background: rgba(56, 189, 248, 0.16);
          border: 1px solid rgba(56, 189, 248, 0.45);
          color: #38bdf8;
          letter-spacing: 0.04em;
          text-transform: uppercase;
        }
        .ma-card {
          flex: 0 0 195px;
          scroll-snap-align: start;
          box-sizing: border-box;
          border: 1px solid rgba(56, 189, 248, 0.28);
          background: linear-gradient(135deg, rgba(56, 189, 248, 0.11), rgba(29, 185, 84, 0.07));
          border-radius: 14px;
          padding: 7px 9px;
          display: flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
          cursor: pointer;
          transition: transform 0.12s ease, border-color 0.15s ease;
        }
        .ma-card.yt-card {
          border-color: rgba(251, 113, 133, 0.3);
          background: linear-gradient(135deg, rgba(244, 63, 94, 0.13), rgba(56, 189, 248, 0.06));
        }
        .favorites-grid.expanded .ma-card {
          flex: initial;
          width: 100%;
        }
        .ma-card:hover {
          border-color: rgba(56, 189, 248, 0.6);
        }
        .ma-card:active {
          transform: scale(0.96);
        }
        .ma-thumb-box {
          width: 36px;
          height: 36px;
          border-radius: 9px;
          background: rgba(56, 189, 248, 0.18);
          flex-shrink: 0;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 15px;
          color: #38bdf8;
          overflow: hidden;
        }
        .ma-thumb-box img {
          width: 100%;
          height: 100%;
          object-fit: cover;
        }
        .ma-fav-pin {
          appearance: none;
          border: none;
          background: transparent;
          color: #64748b;
          font-size: 14px;
          padding: 2px;
          cursor: pointer;
          flex-shrink: 0;
        }
        .ma-fav-pin.favorited {
          color: #facc15;
        }

        /* Compact Curated Quick Vibes Grid */
        .playlists-grid {
          display: grid;
          grid-template-columns: repeat(2, 1fr);
          gap: 8px;
        }
        .playlist-card {
          appearance: none;
          border: 1px solid rgba(255, 255, 255, 0.12);
          border-radius: 15px;
          padding: 10px 11px;
          color: #ffffff;
          text-align: left;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          min-height: 60px;
          box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
          transition: transform 0.12s ease, filter 0.12s ease;
        }
        .playlist-card:hover {
          filter: brightness(1.08);
        }
        .playlist-card:active {
          transform: scale(0.96);
        }
        .pl-top-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          margin-bottom: 4px;
        }
        .pl-tag {
          font-size: 8.5px;
          font-weight: 800;
          letter-spacing: 0.08em;
          padding: 2px 6px;
          border-radius: 99px;
          background: rgba(0, 0, 0, 0.35);
        }
        .pl-play-icon {
          font-size: 10px;
          opacity: 0.85;
        }
        .pl-title {
          font-size: 12.5px;
          font-weight: 800;
          line-height: 1.2;
        }
        .pl-sub {
          font-size: 10px;
          color: rgba(255, 255, 255, 0.82);
          margin-top: 2px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
      </style>

      <div class="music-shell mode-portrait" id="musicShell">
        <!-- ZONE 1: SINGLE-ROW COMPACT BAR (SPOTIFY / YOUTUBE + POP-UP SEARCH TRIGGER) -->
        <div class="zone-header">
          <div class="top-bar">
            <div class="service-pills">
              <button class="service-pill" id="svcSpotifyBtn">
                <svg viewBox="0 0 24 24"><path d="M17.9,10.9C14.7,9 9.35,8.8 6.3,9.75C5.8,9.9 5.3,9.6 5.15,9.15C5,8.65 5.3,8.15 5.75,8C9.3,6.95 15.15,7.15 18.85,9.35C19.3,9.6 19.45,10.2 19.2,10.65C18.95,11 18.35,11.15 17.9,10.9M17.8,13.7C17.55,14.05 17.1,14.2 16.75,13.95C14.05,12.3 9.95,11.8 6.8,12.8C6.4,12.9 5.95,12.7 5.85,12.3C5.75,11.9 5.95,11.45 6.35,11.35C10,10.25 14.5,10.8 17.6,12.7C17.9,12.85 18.05,13.35 17.8,13.7M16.6,16.45C16.4,16.75 16.05,16.85 15.75,16.65C13.4,15.2 10.45,14.9 6.95,15.7C6.6,15.8 6.3,15.55 6.2,15.25C6.1,14.9 6.35,14.6 6.65,14.5C10.45,13.65 13.75,14 16.35,15.6C16.7,15.75 16.75,16.15 16.6,16.45M12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12A10,10 0 0,0 12,2Z"/></svg>
                <span>Spotify</span>
              </button>
              <button class="service-pill" id="svcYoutubeBtn">
                <svg viewBox="0 0 24 24"><path d="M10,15L15.19,12L10,9V15M21.56,7.17C21.69,7.64 21.78,8.27 21.84,9.07C21.91,9.87 21.94,10.56 21.94,11.16L22,12C22,14.19 21.84,15.8 21.56,16.83C21.31,17.73 20.73,18.31 19.83,18.56C19.36,18.69 18.5,18.78 17.18,18.84C15.88,18.91 14.69,18.94 13.59,18.94L12,19C7.81,19 5.2,18.84 4.17,18.56C3.27,18.31 2.69,17.73 2.44,16.83C2.31,16.36 2.22,15.73 2.16,14.93C2.09,14.13 2.06,13.44 2.06,12.84L2,12C2,9.81 2.16,8.2 2.44,7.17C2.69,6.27 3.27,5.69 4.17,5.44C4.64,5.31 5.5,5.22 6.82,5.16C8.12,5.09 9.31,5.06 10.41,5.06L12,5C16.19,5 18.8,5.16 19.83,5.44C20.73,5.69 21.31,6.27 21.56,7.17Z"/></svg>
                <span>YouTube</span>
              </button>
            </div>

            <button type="button" class="search-trigger-btn" id="openSearchModalBtn">
              <svg viewBox="0 0 24 24"><path d="M9.5,3A6.5,6.5 0 0,1 16,9.5C16,11.11 15.41,12.59 14.44,13.73L14.71,14H15.5L20.5,19L19,20.5L14,15.5V14.71L13.73,14.44C12.59,15.41 11.11,16 9.5,16A6.5,6.5 0 0,1 3,9.5A6.5,6.5 0 0,1 9.5,3M9.5,5C7,5 5,7 5,9.5C5,12 7,14 9.5,14C12,14 14,12 14,9.5C14,7 12,5 9.5,5Z"/></svg>
              <span class="search-trigger-text" id="searchTriggerText">Search songs, artists...</span>
            </button>
          </div>
        </div>

        <!-- ZONE 2: STREAMLINED NOW PLAYING + INTEGRATED OUTPUT & ROOM MIXER -->
        <div class="zone-player">
          <div class="now-playing-card">
            <div class="np-top">
              <div class="np-art" id="npArt"></div>
              <div class="np-meta">
                <div class="np-badges">
                  <span class="np-target-badge" id="npTargetBadge">Whole House</span>
                  <span class="np-playlist-badge" id="npPlaylistBadge"></span>
                </div>
                <div class="np-title-viewport" id="npTitleViewport">
                  <div class="np-title" id="npTitle">Ready to Play</div>
                </div>
                <div class="np-artist" id="npArtist">Pick a favorite or vibe below</div>
              </div>
              <div class="np-top-actions">
                <button type="button" class="np-explicit-btn clean-active" id="topCleanFilterBtn" title="Toggle Explicit Content Filter">
                  <span class="e-box">E</span>
                  <span id="topCleanFilterText">Clean</span>
                </button>
                <button class="np-fav-btn" id="npFavBtn" title="Save Song to Favorites">★</button>
              </div>
            </div>

            <!-- Interactive Song Progress Bar / Time Slider + Back/Forward 15s -->
            <div class="np-progress-row" id="npProgressRow">
              <button type="button" class="seek-skip-btn" id="btnSeekBack15" title="Rewind 15 seconds">↺ 15s</button>
              <span class="np-time-label" id="npElapsed">0:00</span>
              <input type="range" min="0" max="210" value="0" step="1" class="np-seek-slider" id="npSeekSlider" />
              <span class="np-time-label right" id="npDuration">0:00</span>
              <button type="button" class="seek-skip-btn" id="btnSeekFwd15" title="Fast-Forward 15 seconds">15s ↻</button>
            </div>

            <!-- Single-row Transport + Master Volume Slider -->
            <div class="np-controls-row">
              <div class="np-transport">
                <button class="np-btn shuffle-active" id="btnShuffle" title="Shuffle On / Off">
                  <svg viewBox="0 0 24 24"><path d="M14.83,13.41L13.42,14.82L16.55,17.95L14.5,20H20V14.5L17.96,16.54L14.83,13.41M14.5,4L16.54,6.04L4,18.59L5.41,20L17.96,7.46L20,9.5V4M10.59,9.17L5.41,4L4,5.41L9.17,10.58L10.59,9.17Z"/></svg>
                </button>
                <button class="np-btn" id="btnPrev" title="Previous Song">
                  <svg viewBox="0 0 24 24"><path d="M6,18V6H8V18H6M9.5,12L18,6V18L9.5,12Z"/></svg>
                </button>
                <button class="np-btn play-primary" id="btnPlayPause" title="Play / Pause">
                  <svg viewBox="0 0 24 24"><path d="M3,5V19L11,12M13,19H16V5H13M18,5V19H21V5"/></svg>
                </button>
                <button class="np-btn" id="btnNext" title="Next Song">
                  <svg viewBox="0 0 24 24"><path d="M16,18H18V6H16M6,18L14.5,12L6,6V18Z"/></svg>
                </button>
                <button class="np-btn" id="btnStop" title="Stop">
                  <svg viewBox="0 0 24 24"><path d="M18,18H6V6H18V18Z"/></svg>
                </button>
              </div>

              <div class="vol-inline-box">
                <button class="vol-mute-btn" id="btnVolMute" title="Mute / Unmute">🔊</button>
                <button type="button" class="vol-step-mini" id="btnVolDown" title="Volume Down">−</button>
                <input type="range" min="0" max="100" value="35" class="vol-slider" id="masterVolSlider" />
                <button type="button" class="vol-step-mini" id="btnVolUp" title="Volume Up">+</button>
                <span class="vol-pct" id="masterVolPct">35%</span>
              </div>
            </div>

            <!-- Integrated Speaker Group Pills + Group Multi-Select Chips + Collapsible Room Mixer -->
            <div class="output-strip">
              <div class="output-strip-header">
                <span>Speaker Output</span>
                <button type="button" class="rooms-drawer-toggle" id="roomsDrawerToggle">
                  Rooms & Volumes (8) ▾
                </button>
              </div>
              <div class="group-pills-row" id="groupPillsRow"></div>
              <div class="group-members-bar" id="groupMembersBar"></div>
              <div class="rooms-drawer" id="roomsDrawer"></div>
            </div>
          </div>
        </div>

        <!-- ZONE 3: MUSIC ASSISTANT LIBRARY, FAVORITES & CURATED QUICK VIBES -->
        <div class="zone-content">
          <div id="maLibrarySection" style="display:none;">
            <div class="section-header">
              <span id="maLibHeaderTitle">🎵 Your Music Assistant Library</span>
              <button type="button" class="fav-expand-btn" id="maLibExpandBtn" style="border-color:rgba(56,189,248,0.35);background:rgba(56,189,248,0.1);color:#38bdf8;">Swipe ↔ · Grid ▾</button>
            </div>
            <div class="favorites-grid" id="maLibraryGrid"></div>
          </div>

          <div class="section-header">
            <span id="favHeaderTitle">★ Favorites</span>
            <button type="button" class="fav-expand-btn" id="favExpandBtn">Swipe ↔ · View All ▾</button>
          </div>
          <div class="favorites-grid" id="favoritesGrid"></div>

          <div class="section-header">
            <span id="curatedHeaderTitle">Quick Vibes</span>
            <span class="ma-status-pill" id="maStatusBadge">MA Ready</span>
          </div>
          <div class="playlists-grid" id="playlistsGrid"></div>
        </div>
      </div>
    `;

    this.shadowRoot.getElementById('svcSpotifyBtn').addEventListener('click', () => this._selectService('spotify'));
    this.shadowRoot.getElementById('svcYoutubeBtn').addEventListener('click', () => this._selectService('youtube'));
    this.shadowRoot.getElementById('openSearchModalBtn').addEventListener('click', () => this._openSearchModal());
    this.shadowRoot.getElementById('topCleanFilterBtn').addEventListener('click', () => this._toggleHideExplicit());
    this.shadowRoot.getElementById('btnShuffle').addEventListener('click', () => this._toggleShuffle());

    this.shadowRoot.getElementById('npFavBtn').addEventListener('click', () => {
      const info = this._getEffectiveTargetInfo();
      const resolved = this._getResolvedTrackForEntity(info.entityId, info.metaKey);
      if (resolved && resolved.title) {
        void this._toggleFavoriteItem({
          title: resolved.title,
          artist: resolved.artist,
          thumb: resolved.thumb,
          service: this._activeService
        });
      }
    });

    this.shadowRoot.getElementById('btnPrev').addEventListener('click', () => this._transportCommand('media_previous_track'));
    this.shadowRoot.getElementById('btnPlayPause').addEventListener('click', () => this._transportCommand('media_play_pause'));
    this.shadowRoot.getElementById('btnNext').addEventListener('click', () => this._transportCommand('media_next_track'));
    this.shadowRoot.getElementById('btnStop').addEventListener('click', () => this._transportCommand('media_stop'));

    const seekSlider = this.shadowRoot.getElementById('npSeekSlider');
    seekSlider.addEventListener('input', (e) => {
      this._isDraggingSeek = true;
      const val = Number(e.target.value) || 0;
      const maxVal = Math.max(1, Number(e.target.max) || 210);
      const pct = Math.min(100, Math.max(0, (val / maxVal) * 100));
      e.target.style.setProperty('--seek-pct', `${pct.toFixed(1)}%`);
      this.shadowRoot.getElementById('npElapsed').textContent = this._formatTime(val);
    });
    seekSlider.addEventListener('change', (e) => {
      const val = Number(e.target.value) || 0;
      this._isDraggingSeek = false;
      void this._seekToPosition(val);
    });

    this.shadowRoot.getElementById('btnSeekBack15').addEventListener('click', () => {
      const info = this._getEffectiveTargetInfo();
      const { position, isActive } = this._getCurrentPlaybackTime({ id: info.metaKey, entityId: info.entityId });
      if (isActive) {
        void this._seekToPosition(Math.max(0, position - 15));
      }
    });
    this.shadowRoot.getElementById('btnSeekFwd15').addEventListener('click', () => {
      const info = this._getEffectiveTargetInfo();
      const { position, duration, isActive } = this._getCurrentPlaybackTime({ id: info.metaKey, entityId: info.entityId });
      if (isActive) {
        void this._seekToPosition(Math.min(Math.max(1, (duration || 210) - 2), position + 15));
      }
    });

    this.shadowRoot.getElementById('btnVolMute').addEventListener('click', () => {
      const info = this._getEffectiveTargetInfo();
      this._toggleMute(info.isCustomMulti ? info.speakerEntityIds : info.entityId);
    });
    // Hold-to-repeat pointer handler (300ms delay, then 90ms repeat) plus keyboard Enter/Space support for master volume.
    const bindVolStepBtn = (btnId, delta) => {
      const btn = this.shadowRoot.getElementById(btnId);
      if (!btn) return;
      let holdTimer = null;
      let repeatTimer = null;
      const stopRepeat = () => {
        if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
        if (repeatTimer) { clearInterval(repeatTimer); repeatTimer = null; }
      };
      btn.addEventListener('pointerdown', (e) => {
        if (e.button && e.button !== 0) return;
        e.preventDefault();
        stopRepeat();
        this._adjustMasterVolume(delta);
        holdTimer = setTimeout(() => {
          repeatTimer = setInterval(() => {
            this._adjustMasterVolume(delta);
          }, 90);
        }, 300);
      });
      ['pointerup', 'pointercancel', 'pointerleave', 'lostpointercapture'].forEach((ev) => {
        btn.addEventListener(ev, stopRepeat);
      });
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this._adjustMasterVolume(delta);
        }
      });
    };
    bindVolStepBtn('btnVolDown', -1);
    bindVolStepBtn('btnVolUp', 1);

    // Mirror dragged master volume visually across member room sliders while dragging; commit to HA only on release.
    const masterSlider = this.shadowRoot.getElementById('masterVolSlider');
    masterSlider.addEventListener('input', (e) => {
      const val = Math.max(0, Math.min(100, Math.round(Number(e.target.value))));
      this.shadowRoot.getElementById('masterVolPct').textContent = `${val}%`;
      const info = this._getEffectiveTargetInfo();
      const mems = info.speakerEntityIds || [];
      if (mems.length > 0) {
        this.shadowRoot.querySelectorAll('.room-mixer-row[data-vol-entity]').forEach((row) => {
          const eid = row.getAttribute('data-vol-entity');
          if (eid && mems.includes(eid)) {
            const sl = row.querySelector('input');
            const pctEl = row.querySelector('.vol-pct');
            if (sl) sl.value = val;
            if (pctEl) pctEl.textContent = `${val}%`;
          }
        });
      }
    });
    masterSlider.addEventListener('change', (e) => {
      const info = this._getEffectiveTargetInfo();
      if (info.isCustomMulti) {
        this._setMultiVolume(info.speakerEntityIds, e.target.value, 0);
      } else {
        this._setVolume(info.entityId, e.target.value, 0);
      }
    });

    this.shadowRoot.getElementById('roomsDrawerToggle').addEventListener('click', () => {
      this._showRoomsDrawer = !this._showRoomsDrawer;
      this._lastSignature = '';
      this._updateUI();
    });

    this.shadowRoot.getElementById('favExpandBtn').addEventListener('click', () => {
      this._favExpanded = !this._isFavExpanded();
      this._lastSignature = '';
      this._updateUI();
    });

    const maLibExpandBtn = this.shadowRoot.getElementById('maLibExpandBtn');
    if (maLibExpandBtn) {
      maLibExpandBtn.addEventListener('click', () => {
        this._maLibExpanded = !this._isMaLibExpanded();
        this._lastSignature = '';
        this._updateUI();
      });
    }
  }

  // Scoped stylesheet injected into the <hub-modal> music search portal.
  _getSearchModalCss() {
    return `
      .cm-body {
        overflow: hidden;
        gap: 10px;
      }
      .search-bar-row {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-shrink: 0;
      }
      .search-form {
        display: flex;
        align-items: center;
        gap: 8px;
        flex: 1;
        min-width: 0;
      }
      .search-input-wrap {
        flex: 1;
        position: relative;
        display: flex;
        align-items: center;
        min-width: 0;
      }
      .search-input {
        width: 100%;
        background: rgba(255, 255, 255, 0.06);
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 14px;
        padding: 10px 12px 10px 34px;
        color: #f8fafc;
        font-size: 13px;
        font-weight: 500;
        outline: none;
      }
      .search-input:focus {
        border-color: rgba(56, 189, 248, 0.6);
      }
      .search-icon {
        position: absolute;
        left: 11px;
        width: 16px;
        height: 16px;
        fill: #64748b;
        pointer-events: none;
      }
      .search-btn {
        appearance: none;
        border: 1px solid rgba(56, 189, 248, 0.45);
        background: rgba(56, 189, 248, 0.18);
        color: #e0f2fe;
        padding: 10px 14px;
        border-radius: 13px;
        font-size: 12.5px;
        font-weight: 700;
        cursor: pointer;
        flex-shrink: 0;
      }
      .clean-filter-pill {
        appearance: none;
        border: 1px solid rgba(255, 255, 255, 0.14);
        background: rgba(255, 255, 255, 0.05);
        color: #94a3b8;
        font-size: 10px;
        font-weight: 800;
        padding: 8px 10px;
        border-radius: 12px;
        cursor: pointer;
        text-transform: uppercase;
        letter-spacing: 0.03em;
        white-space: nowrap;
        flex-shrink: 0;
        transition: all 0.15s ease;
      }
      .clean-filter-pill.active {
        background: rgba(16, 185, 129, 0.2);
        color: #34d399;
        border-color: rgba(16, 185, 129, 0.5);
      }
      .modal-results-scroll {
        flex: 1 1 auto;
        min-height: 0;
        max-height: min(56vh, 460px);
        overflow-y: auto;
        -webkit-overflow-scrolling: touch;
        overscroll-behavior: contain;
        display: flex;
        flex-direction: column;
        gap: 7px;
        padding-right: 2px;
      }
      .result-item {
        width: 100%;
        border: 1px solid rgba(255, 255, 255, 0.08);
        background: rgba(255, 255, 255, 0.04);
        border-radius: 14px;
        padding: 7px 9px;
        color: #f8fafc;
        display: flex;
        align-items: center;
        gap: 9px;
        box-sizing: border-box;
        min-width: 0;
      }
      .result-main-click {
        display: flex;
        align-items: center;
        gap: 9px;
        flex: 1;
        min-width: 0;
        cursor: pointer;
      }
      .result-thumb {
        width: 42px;
        height: 42px;
        border-radius: 9px;
        object-fit: cover;
        background: #1e293b;
        flex-shrink: 0;
      }
      .result-text {
        min-width: 0;
        flex: 1;
      }
      .result-title-viewport {
        width: 100%;
        overflow: hidden;
        position: relative;
      }
      .result-title {
        display: inline-block;
        font-size: 12.5px;
        font-weight: 700;
        color: #f8fafc;
        white-space: nowrap;
        will-change: transform;
      }
      .result-title.scrolling {
        animation: npTitleMarquee var(--marquee-duration, 9s) ease-in-out infinite;
      }
      @keyframes npTitleMarquee {
        0%, 20% { transform: translateX(0); }
        70%, 86% { transform: translateX(var(--marquee-offset, -60px)); }
        100% { transform: translateX(0); }
      }
      .result-artist {
        font-size: 11px;
        color: #94a3b8;
        margin-top: 1px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .result-fav-btn {
        appearance: none;
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: rgba(255, 255, 255, 0.05);
        color: #94a3b8;
        width: 32px;
        height: 32px;
        border-radius: 9px;
        font-size: 14px;
        cursor: pointer;
        flex-shrink: 0;
      }
      .result-fav-btn.favorited {
        color: #facc15;
        border-color: rgba(250, 204, 21, 0.5);
        background: rgba(250, 204, 21, 0.15);
      }
      .result-play-pill {
        appearance: none;
        border: 1px solid rgba(56, 189, 248, 0.45);
        background: rgba(56, 189, 248, 0.18);
        color: #e0f2fe;
        font-size: 11px;
        font-weight: 800;
        padding: 6px 10px;
        border-radius: 9px;
        cursor: pointer;
        flex-shrink: 0;
      }
    `;
  }

  // Measures overflowing track titles on the next frame and applies dynamic CSS marquee offsets/durations.
  _refreshMarquees() {
    if (!this.shadowRoot) return;
    requestAnimationFrame(() => {
      if (!this.shadowRoot) return;
      const pairs = [
        [this.shadowRoot.getElementById('npTitleViewport'), this.shadowRoot.getElementById('npTitle')]
      ];
      if (this._searchModalOpen && window.HubModal) {
        const portal = window.HubModal.getPortal('music-search');
        if (portal && portal.bodyEl) {
          portal.bodyEl.querySelectorAll('.result-title-viewport').forEach((vp) => {
            const tr = vp.querySelector('.result-title');
            if (tr) pairs.push([vp, tr]);
          });
        }
      }

      for (const [vp, tr] of pairs) {
        if (!vp || !tr) continue;
        tr.classList.remove('scrolling');
        tr.style.removeProperty('--marquee-offset');
        tr.style.removeProperty('--marquee-duration');
        const vpW = vp.clientWidth;
        const trW = tr.scrollWidth;
        if (vpW > 0 && trW > vpW + 2) {
          const diff = trW - vpW + 10;
          const dur = Math.max(6, Math.min(18, Math.round(diff / 18) + 6));
          tr.style.setProperty('--marquee-offset', `-${diff}px`);
          tr.style.setProperty('--marquee-duration', `${dur}s`);
          tr.classList.add('scrolling');
        }
      }
    });
  }

  // === Reactive UI Renderer ===

  // Reconciles header controls, Now Playing card, Cast groups/member chips, room mixer, MA library, Favorites, Quick Vibes, and search modal.
  _updateUI() {
    if (!this._hass || !this._initialized) return;
    this._updateLayoutMode(true);

    const targetInfo = this._getEffectiveTargetInfo();
    const target = targetInfo.target || this._getTarget();
    const targetState = this._getEffectiveStateObj(targetInfo.entityId);

    // 1. Service Buttons, Clean Filter Pill & Search Prompt
    const spBtn = this.shadowRoot.getElementById('svcSpotifyBtn');
    const ytBtn = this.shadowRoot.getElementById('svcYoutubeBtn');
    spBtn.className = `service-pill ${this._activeService === 'spotify' ? 'active-spotify' : ''}`;
    ytBtn.className = `service-pill ${this._activeService === 'youtube' ? 'active-youtube' : ''}`;

    const topCleanBtn = this.shadowRoot.getElementById('topCleanFilterBtn');
    const topCleanTxt = this.shadowRoot.getElementById('topCleanFilterText');
    if (topCleanBtn && topCleanTxt) {
      topCleanBtn.className = `np-explicit-btn ${this._hideExplicit ? 'clean-active' : ''}`;
      topCleanTxt.textContent = this._hideExplicit ? 'Clean' : 'Explicit';
    }

    const shufTransportBtn = this.shadowRoot.getElementById('btnShuffle');
    if (shufTransportBtn) {
      shufTransportBtn.className = `np-btn ${this._shuffleEnabled ? 'shuffle-active' : ''}`;
    }

    this.shadowRoot.getElementById('searchTriggerText').textContent =
      this._activeService === 'spotify' ? 'Search Spotify songs, artists...' : 'Search YouTube music...';

    // 2. Now Playing Card (Real Song Title + Artist Name + Official Cover Art)
    let resolved = this._getResolvedTrackForEntity(targetInfo.entityId, targetInfo.metaKey);
    if (!resolved && targetInfo.isCustomMulti) {
      for (const eid of targetInfo.entityIds) {
        resolved = this._getResolvedTrackForEntity(eid, targetInfo.metaKey);
        if (resolved && resolved.title) break;
      }
    }
    const hasTrack = Boolean(resolved && resolved.title);
    const displayTitle = hasTrack ? resolved.title : `Ready on ${targetInfo.shortName}`;
    const displayArtist = hasTrack
      ? (resolved.artist || 'Playing Now')
      : `${targetInfo.subtitle} · Tap any favorite or vibe below`;
    const displayThumb = (resolved && resolved.thumb) || '';
    const playlistName = (resolved && resolved.playlistName) || '';

    this.shadowRoot.getElementById('npTargetBadge').textContent = targetInfo.shortName;
    const plBadge = this.shadowRoot.getElementById('npPlaylistBadge');
    if (playlistName && playlistName.toLowerCase() !== displayTitle.toLowerCase()) {
      plBadge.textContent = playlistName;
      plBadge.style.display = 'inline-block';
    } else {
      plBadge.style.display = 'none';
    }

    const npTitleEl = this.shadowRoot.getElementById('npTitle');
    const npArtistEl = this.shadowRoot.getElementById('npArtist');
    npTitleEl.textContent = displayTitle;
    npTitleEl.title = displayTitle;
    npArtistEl.textContent = displayArtist;
    npArtistEl.title = displayArtist;

    const npFavBtn = this.shadowRoot.getElementById('npFavBtn');
    if (hasTrack) {
      const isFav = this._isFavorited(resolved.title, resolved.artist);
      npFavBtn.className = `np-fav-btn ${isFav ? 'favorited' : ''}`;
      npFavBtn.style.display = 'flex';
    } else {
      npFavBtn.style.display = 'none';
    }

    const npArt = this.shadowRoot.getElementById('npArt');
    const musicNoteSvg = `<svg viewBox="0 0 24 24"><path d="M12,3V13.55C11.41,13.21 10.73,13 10,13A4,4 0 0,0 6,17A4,4 0 0,0 10,21A4,4 0 0,0 14,17V7H18V3H12Z"/></svg>`;
    if (displayThumb) {
      npArt.innerHTML = `<img src="${displayThumb}" alt="" />`;
      const imgEl = npArt.querySelector('img');
      if (imgEl) {
        imgEl.addEventListener('error', () => {
          npArt.innerHTML = musicNoteSvg;
        });
      }
    } else {
      npArt.innerHTML = musicNoteSvg;
    }

    // Master Volume (live overall average across selected group or custom multi-speakers!)
    const volPct = this._getMasterVolumePct(targetInfo);
    const isMuted = Boolean(targetState && targetState.attributes && targetState.attributes.is_volume_muted);
    this.shadowRoot.getElementById('btnVolMute').textContent = isMuted ? '🔇' : '🔊';
    this.shadowRoot.getElementById('masterVolSlider').value = volPct;
    this.shadowRoot.getElementById('masterVolPct').textContent = `${volPct}%`;

    // 3. Integrated Output Strip: 4 Main Speaker Group Pills + Group Member Multi-Select Chips + Rooms & Mixer Drawer
    const selectedSpkSet = new Set(targetInfo.speakerEntityIds || []);
    const groupPillsRow = this.shadowRoot.getElementById('groupPillsRow');
    groupPillsRow.innerHTML = '';
    const groups = this._targets.filter((t) => t.category === 'groups');
    for (const g of groups) {
      const st = this._getEffectiveStateObj(g.entityId);
      const isPlaying = st && st.state === 'playing';
      const isExactSelected = !targetInfo.isCustomMulti && targetInfo.target && targetInfo.target.id === g.id;
      const isPartialContext = targetInfo.isCustomMulti && this._lastGroupId === g.id;
      const pill = document.createElement('button');
      pill.className = `group-pill ${isExactSelected ? 'active' : (isPartialContext ? 'partial' : '')}`;
      pill.innerHTML = `
        ${isPlaying ? `<span class="group-pill-dot"></span>` : ''}
        <span>${g.pillLabel}</span>
      `;
      pill.addEventListener('click', () => this._selectTarget(g.id));
      groupPillsRow.appendChild(pill);
    }

    const rooms = this._targets.filter((t) => t.category === 'rooms');
    const roomByEntity = new Map(rooms.map((r) => [r.entityId, r]));

    // 3B. Inline Multi-Select Individual Speaker Chips Under the Active Group
    const groupMembersBar = this.shadowRoot.getElementById('groupMembersBar');
    if (groupMembersBar) {
      const contextGroup = groups.find((g) => g.id === (!targetInfo.isCustomMulti && targetInfo.target && targetInfo.target.category === 'groups' ? targetInfo.target.id : this._lastGroupId)) || groups[0];
      const grpMems = contextGroup ? this._getGroupMembers(contextGroup) : [];
      const extraSelected = (targetInfo.speakerEntityIds || []).filter((eid) => !grpMems.includes(eid));
      const chipEntities = [...grpMems, ...extraSelected].filter((eid) => roomByEntity.has(eid));

      if (chipEntities.length > 0) {
        groupMembersBar.style.display = 'flex';
        const checkedInGroup = chipEntities.filter((eid) => selectedSpkSet.has(eid)).length;
        const showReset = Boolean(contextGroup && (targetInfo.isCustomMulti || (targetInfo.target && targetInfo.target.category === 'rooms')));
        groupMembersBar.innerHTML = `
          <div class="group-members-label">
            <span>${contextGroup ? `${contextGroup.shortName} Speakers (${checkedInGroup}/${chipEntities.length})` : 'Selected Speakers'}</span>
            ${showReset ? `<button type="button" class="group-members-reset" id="resetGroupMembersBtn">Select All ${contextGroup.shortName}</button>` : ''}
          </div>
        `;
        const resetBtn = groupMembersBar.querySelector('#resetGroupMembersBtn');
        if (resetBtn && contextGroup) {
          resetBtn.addEventListener('click', () => this._selectTarget(contextGroup.id));
        }
        for (const eid of chipEntities) {
          const rObj = roomByEntity.get(eid);
          if (!rObj) continue;
          const isChecked = selectedSpkSet.has(eid);
          const rSt = this._hass.states[eid];
          const inRealPlayingGroup = groups.some((g) => {
            const gSt = this._hass.states[g.entityId];
            if (!gSt || gSt.state !== 'playing') return false;
            const liveMems = this._liveGroupMembers && this._liveGroupMembers[g.entityId];
            return Array.isArray(liveMems) && liveMems.includes(eid);
          });
          const isLivePlaying = Boolean((rSt && rSt.state === 'playing') || inRealPlayingGroup);
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = `member-chip ${isChecked ? 'checked' : ''}`;
          chip.title = isChecked ? `Uncheck ${rObj.name}` : `Include ${rObj.name}`;
          chip.innerHTML = `
            <span class="member-chip-box">${isChecked ? '✓' : ''}</span>
            <span>${rObj.shortName}</span>
            ${isLivePlaying ? `<span class="group-pill-dot"></span>` : ''}
          `;
          chip.addEventListener('click', () => this._toggleSpeakerSelection(eid));
          groupMembersBar.appendChild(chip);
        }
      } else {
        groupMembersBar.style.display = 'none';
      }
    }

    const selectedIsRoom = !targetInfo.isCustomMulti && targetInfo.target && targetInfo.target.category === 'rooms';
    const drawerOpen = this._showRoomsDrawer || selectedIsRoom;
    const drawerToggle = this.shadowRoot.getElementById('roomsDrawerToggle');
    drawerToggle.textContent = drawerOpen
      ? `Hide Rooms & Mixer ▴`
      : `Rooms & Volumes (${rooms.length}) ▾`;

    const roomsDrawer = this.shadowRoot.getElementById('roomsDrawer');
    roomsDrawer.className = `rooms-drawer ${drawerOpen ? 'open' : ''}`;
    if (drawerOpen) {
      roomsDrawer.innerHTML = '';
      for (const r of rooms) {
        const rState = this._hass.states[r.entityId];
        // Only show green dot on an individual speaker if that speaker ITSELF is playing,
        // OR if a real Google Cast group whose LIVE Google Home membership actually includes this speaker is playing!
        const inRealPlayingGroup = groups.some((g) => {
          const gSt = this._hass.states[g.entityId];
          if (!gSt || gSt.state !== 'playing') return false;
          const liveMems = this._liveGroupMembers && this._liveGroupMembers[g.entityId];
          return Array.isArray(liveMems) && liveMems.includes(r.entityId);
        });
        const rPlaying = Boolean((rState && rState.state === 'playing') || inRealPlayingGroup);
        const rChecked = selectedSpkSet.has(r.entityId);
        const rSoloSelected = !targetInfo.isCustomMulti && targetInfo.target && targetInfo.target.id === r.id;
        const rVol = this._getDisplayVolumePct(r.entityId);

        const row = document.createElement('div');
        row.className = 'room-mixer-row';
        row.setAttribute('data-vol-entity', r.entityId);
        row.innerHTML = `
          <button type="button" class="room-check-btn ${rChecked ? 'checked' : ''}" title="${rChecked ? 'Remove from selection' : 'Add to selection'}">${rChecked ? '✓' : ''}</button>
          <button type="button" class="room-select-btn ${rSoloSelected ? 'active' : ''}" title="Solo ${r.name}">
            <span>${r.shortName}</span>
            ${rPlaying ? `<span class="group-pill-dot"></span>` : ''}
          </button>
          <input type="range" min="0" max="100" value="${rVol}" class="vol-slider" />
          <span class="vol-pct">${rVol}%</span>
        `;
        row.querySelector('.room-check-btn').addEventListener('click', () => this._toggleSpeakerSelection(r.entityId));
        row.querySelector('.room-select-btn').addEventListener('click', () => this._selectTarget(r.id));
        const sl = row.querySelector('input');
        const pctSpan = row.querySelector('.vol-pct');
        sl.addEventListener('input', (e) => {
          pctSpan.textContent = `${e.target.value}%`;
        });
        sl.addEventListener('change', (e) => {
          this._setVolume(r.entityId, e.target.value);
        });
        roomsDrawer.appendChild(row);
      }
    }

    // 4A. Render Music Assistant Synced Playlists Section
    const maSection = this.shadowRoot.getElementById('maLibrarySection');
    const maGrid = this.shadowRoot.getElementById('maLibraryGrid');
    const maHeaderTitle = this.shadowRoot.getElementById('maLibHeaderTitle');
    const maExpandBtn = this.shadowRoot.getElementById('maLibExpandBtn');
    const maBadge = this.shadowRoot.getElementById('maStatusBadge');
    if (maBadge) {
      maBadge.innerHTML = this._maConnected
        ? `<span class="group-pill-dot"></span><span>MA Connected</span>`
        : `<span>1-Tap Play</span>`;
    }
    const maList = Array.isArray(this._maPlaylists) ? this._maPlaylists : [];
    if (maSection && maGrid) {
      if (maList.length > 0) {
        maSection.style.display = 'block';
        if (maHeaderTitle) {
          maHeaderTitle.textContent = `🎵 Music Assistant Library (${maList.length})`;
        }
        const maExpanded = this._isMaLibExpanded();
        if (maExpandBtn) {
          maExpandBtn.textContent = maExpanded
            ? `Collapse to 1 Row ▴`
            : `Swipe ↔ · Grid (${maList.length}) ▾`;
        }
        maGrid.className = `favorites-grid ${maExpanded ? 'expanded' : ''}`;
        maGrid.innerHTML = '';
        for (const pl of maList) {
          const isYt = pl.service === 'youtube' || pl.provider_domain === 'ytmusic';
          const isFav = this._isFavorited(pl.title, pl.artist);
          const card = document.createElement('div');
          card.className = `ma-card ${isYt ? 'yt-card' : ''}`;
          card.title = pl.artist ? `${pl.title} — ${pl.artist}` : (pl.title || '');
          const fallbackIcon = isYt ? '▶' : '♫';
          card.innerHTML = `
            <div class="ma-thumb-box">${pl.thumb ? `<img src="${pl.thumb}" alt="" />` : fallbackIcon}</div>
            <div class="fav-text">
              <div class="fav-title">${pl.title}</div>
              <div class="fav-artist">${pl.artist || 'Music Assistant'}</div>
            </div>
            <button class="ma-fav-pin ${isFav ? 'favorited' : ''}" title="${isFav ? 'Pinned in Favorites' : 'Pin to Favorites'}">★</button>
          `;
          const thumbImg = card.querySelector('.ma-thumb-box img');
          if (thumbImg) {
            thumbImg.addEventListener('error', () => {
              card.querySelector('.ma-thumb-box').textContent = fallbackIcon;
            });
          }
          card.addEventListener('click', (e) => {
            if (e.target.classList.contains('ma-fav-pin')) return;
            void this._playMusicItem(pl);
          });
          card.querySelector('.ma-fav-pin').addEventListener('click', (e) => {
            e.stopPropagation();
            void this._toggleFavoriteItem(pl);
          });
          maGrid.appendChild(card);
        }
      } else {
        maSection.style.display = 'none';
      }
    }

    // 4B. Render Favorites Section (Single-row horizontal swipe carousel by default; optional Expand All toggle)
    const favHeaderTitle = this.shadowRoot.getElementById('favHeaderTitle');
    if (favHeaderTitle) {
      favHeaderTitle.textContent = `★ Favorites (${this._favorites.length})`;
    }
    const favExpanded = this._isFavExpanded();
    const favExpandBtn = this.shadowRoot.getElementById('favExpandBtn');
    if (favExpandBtn) {
      favExpandBtn.textContent = favExpanded
        ? `Collapse to 1 Row ▴`
        : `Swipe ↔ · Grid (${this._favorites.length}) ▾`;
    }
    const favGrid = this.shadowRoot.getElementById('favoritesGrid');
    const prevFavScrollLeft = favGrid.scrollLeft || 0;
    favGrid.className = `favorites-grid ${favExpanded ? 'expanded' : ''}`;
    favGrid.innerHTML = '';
    for (const fav of this._favorites) {
      const card = document.createElement('div');
      card.className = 'fav-card';
      card.title = fav.artist ? `${fav.title} — ${fav.artist}` : (fav.title || '');
      card.innerHTML = `
        <div class="fav-thumb-box">${fav.thumb ? `<img src="${fav.thumb}" alt="" />` : '★'}</div>
        <div class="fav-text">
          <div class="fav-title">${fav.title}</div>
          <div class="fav-artist">${fav.artist || 'Favorite'}</div>
        </div>
        <button class="fav-remove-btn" title="Remove from Favorites">★</button>
      `;
      const thumbImg = card.querySelector('.fav-thumb-box img');
      if (thumbImg) {
        thumbImg.addEventListener('error', () => {
          card.querySelector('.fav-thumb-box').textContent = '★';
        });
      }
      card.addEventListener('click', (e) => {
        if (e.target.classList.contains('fav-remove-btn')) return;
        void this._playMusicItem(fav);
      });
      card.querySelector('.fav-remove-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        void this._toggleFavoriteItem(fav);
      });
      favGrid.appendChild(card);
    }
    if (prevFavScrollLeft) favGrid.scrollLeft = prevFavScrollLeft;

    // 5. Render Curated Quick Vibes
    this.shadowRoot.getElementById('curatedHeaderTitle').textContent =
      `${this._activeService === 'spotify' ? 'Spotify' : 'YouTube'} Quick Vibes → ${targetInfo.shortName}`;

    const playlistsGrid = this.shadowRoot.getElementById('playlistsGrid');
    playlistsGrid.innerHTML = '';
    const list = this._curatedPlaylists[this._activeService] || [];
    for (const pl of list) {
      const btn = document.createElement('button');
      btn.className = 'playlist-card';
      btn.title = pl.subtitle ? `${pl.title} — ${pl.subtitle}` : (pl.title || '');
      btn.style.background = pl.gradient;
      btn.innerHTML = `
        <div class="pl-top-row">
          <span class="pl-tag">${pl.tag}</span>
          <span class="pl-play-icon">▶</span>
        </div>
        <div>
          <div class="pl-title">${pl.title}</div>
          <div class="pl-sub">${pl.subtitle}</div>
        </div>
      `;
      btn.addEventListener('click', () => this._playMusicItem(pl));
      playlistsGrid.appendChild(btn);
    }

    // 6. Render Search Pop-Up Modal via <hub-modal> portal
    if (window.HubModal) {
      if (!this._searchModalOpen) {
        window.HubModal.closePortal('music-search', true);
      } else {
        const modalTitle = this._isSearching
          ? `Searching ${this._activeService === 'spotify' ? 'Spotify' : 'YouTube'}...`
          : `${this._activeService === 'spotify' ? 'Spotify' : 'YouTube'} → ${targetInfo.shortName}`;
        const portal = window.HubModal.getPortal('music-search', {
          title: modalTitle,
          maxWidth: '540px',
          flush: false,
          extraCss: this._getSearchModalCss(),
          onClose: () => {
            this._searchModalOpen = false;
            this._lastSignature = '';
          },
        });
        const body = portal.bodyEl;
        body.__musicHubOwner = this;

        if (!body.querySelector('#modalSearchForm')) {
          body.innerHTML = `
            <div class="search-bar-row">
              <form class="search-form" id="modalSearchForm">
                <div class="search-input-wrap">
                  <svg class="search-icon" viewBox="0 0 24 24"><path d="M9.5,3A6.5,6.5 0 0,1 16,9.5C16,11.11 15.41,12.59 14.44,13.73L14.71,14H15.5L20.5,19L19,20.5L14,15.5V14.71L13.73,14.44C12.59,15.41 11.11,16 9.5,16A6.5,6.5 0 0,1 3,9.5A6.5,6.5 0 0,1 9.5,3M9.5,5C7,5 5,7 5,9.5C5,12 7,14 9.5,14C12,14 14,12 14,9.5C14,7 12,5 9.5,5Z"/></svg>
                  <input type="text" class="search-input" id="modalSearchInput" placeholder="Type song, artist, or album..." />
                </div>
                <button type="submit" class="search-btn">Search</button>
              </form>
              <button type="button" class="clean-filter-pill active" id="modalCleanFilterBtn" title="Toggle Explicit Song Filter">🛡️ Clean</button>
            </div>
            <div class="modal-results-scroll" id="modalResultsList"></div>
          `;
          const modalForm = body.querySelector('#modalSearchForm');
          const modalInput = body.querySelector('#modalSearchInput');
          modalForm.addEventListener('submit', (e) => {
            e.preventDefault();
            if (body.__musicHubOwner) {
              body.__musicHubOwner._performSearch(modalInput.value);
            }
          });
          body.querySelector('#modalCleanFilterBtn').addEventListener('click', () => {
            if (body.__musicHubOwner) {
              body.__musicHubOwner._toggleHideExplicit();
            }
          });
        }

        const modalCleanBtn = body.querySelector('#modalCleanFilterBtn');
        if (modalCleanBtn) {
          modalCleanBtn.textContent = this._hideExplicit ? '🛡️ Clean Only' : '🅴 Explicit On';
          modalCleanBtn.className = `clean-filter-pill ${this._hideExplicit ? 'active' : ''}`;
        }

        const modalList = body.querySelector('#modalResultsList');
        const prevModalScrollTop = modalList ? modalList.scrollTop : 0;
        if (modalList) {
          modalList.innerHTML = '';
          for (const item of this._searchResults) {
            const isFav = this._isFavorited(item.title, item.artist);
            const isPl = Boolean(item.is_playlist || item.isPlaylist);
            const row = document.createElement('div');
            row.className = 'result-item';
            row.innerHTML = `
              <div class="result-main-click">
                <img class="result-thumb" src="${item.thumbnail || ''}" alt="" loading="lazy" />
                <div class="result-text">
                  <div class="result-title-viewport">
                    <div class="result-title">${item.title}</div>
                  </div>
                  <div class="result-artist">${item.artist}${(!isPl && item.duration) ? ` · ${item.duration}` : ''}</div>
                </div>
              </div>
              <button class="result-fav-btn ${isFav ? 'favorited' : ''}" title="Save to Favorites">★</button>
              <button class="result-play-pill">${isPl ? '▶ Mix' : '▶ Play'}</button>
            `;
            const mainClick = row.querySelector('.result-main-click');
            mainClick.title = item.artist ? `${item.title} — ${item.artist}` : (item.title || '');
            mainClick.addEventListener('click', () => this._playMusicItem(item));
            row.querySelector('.result-play-pill').addEventListener('click', () => this._playMusicItem(item));
            row.querySelector('.result-fav-btn').addEventListener('click', () => this._toggleFavoriteItem(item));
            modalList.appendChild(row);
          }
          if (prevModalScrollTop) modalList.scrollTop = prevModalScrollTop;
        }
        portal.open();
      }
    }

    this._tickProgress();
    this._refreshMarquees();
  }

  getCardSize() {
    return 8;
  }
}

// === Card Registration & Hot-Upgrade Hook ===

const MUSIC_HUB_VER = 54;
window.HubCore.registerCard(
  'unified-music-hub',
  UnifiedMusicHub,
  MUSIC_HUB_VER,
  {
    name: 'Unified Spotify & YouTube Music Hub',
    description: 'Whole-home Spotify & YouTube music controller for Cast speaker groups and room speakers.',
  },
  (el) => {
    if ((el._musicHubVersion || 0) < MUSIC_HUB_VER) {
      el._musicHubVersion = MUSIC_HUB_VER;
      if (typeof el._buildDefaultTargets === 'function') {
        el._targets = el._buildDefaultTargets();
      }
      el._optimisticVolumes = el._optimisticVolumes || {};
      el._liveGroupMembers = el._liveGroupMembers || {};
      el._volCommitTimers = el._volCommitTimers || {};
      el._selectedSpeakers = null;
      el._lastGroupId = el._lastGroupId || 'whole_house';
      el._isTransferring = false;
      el._favExpanded = null;
      el._maLibExpanded = null;
      el._lastSignature = '';
      if (el._initialized) {
        el._renderSkeleton();
        el._updateLayoutMode();
      }
      void el._fetchNowPlaying();
      if (el._hass) el._updateUI();
    }
  }
);
