/**
 * Home Hub — Floating Settings Cog, Holiday Effects & Dashboard Settings Modal (hub-settings-ui.js) v8
 *
 * Load order: Core `extra_module` loaded after `ha-modal-core.js`, `hub-core.js`,
 * `ha-seasonal-themes.js` (`window.HubTheme`), `hub-shell.js` (`window.HubShell`),
 * and `hub-privacy.js` (`window.HubPrivacy`). Coordinates floating header placement with `window.HubAssist`.
 *
 * Extracted from ha-seasonal-themes.js into its own focused core module (`window.HubSettingsUI`):
 *  - Subscribes to `window.HubTheme` for active per-user theme settings, theme catalog, and server resources
 *  - Subscribes to `window.HubPrivacy` for Screenshot / Privacy Mode (hide all IPs & names on all views)
 *  - Consumes header metrics from `window.HubShell` to align the floating `⚙️` pill & string lights
 *    (without re-rendering the open modal)
 *  - Renders `#ha-floating-seasonal-cog`, `#ha-floating-garland-bar`, `#ha-holiday-particles-layer`
 *    (falling holiday particles + Matrix Code digital rain), and `#ha-seasonal-dialog`
 *  - Controls tab: Privacy / Screenshot Mode toggle, Refresh Dashboard, Full Reload, Jump to Dashboard
 *    (filtered via `HubAccess`), and Loaded Versions summary
 *  - Themes tab: Garland/Particles toggles, Auto-Holiday card, Seasons/Holidays/Fun category subtabs
 *    + theme grid writing per-user changes back to `window.HubTheme.setConfig(...)` with scroll-preserving diffing
 *  - Auto-imports newer frontend resources in open tabs when `theme_hub` reports updated versions.
 */
(() => {
  const HUB_SETTINGS_UI_VER = 10;
  if (window.__hubSettingsUiVer && window.__hubSettingsUiVer >= HUB_SETTINGS_UI_VER) {
    return;
  }
  window.__hubSettingsUiVer = HUB_SETTINGS_UI_VER;

  if (typeof window.__hubSettingsUiCleanup === 'function') {
    try { window.__hubSettingsUiCleanup(); } catch (_) {}
  }

  // Remove any legacy pre-split seasonal overlay roots during hot-upgrade
  ['ha-seasonal-root', 'ha-seasonal-root-v26', 'ha-seasonal-root-v27', 'ha-seasonal-root-v29', 'ha-seasonal-root-v30', 'ha-seasonal-root-v31'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.remove();
  });

  // === Floating Overlay SVG & Stylesheet ===

  const COG_SVG = `
    <svg class="cog-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="12" r="3"></circle>
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
    </svg>
  `;

  const OVERLAY_CSS = `
    #ha-floating-seasonal-cog {
      position: fixed;
      top: 64px;
      right: 12px;
      z-index: 2147483645;
      height: 38px;
      padding: 0 13px;
      border-radius: 999px;
      border: 1.5px solid #f59e0b;
      background: rgba(15, 23, 42, 0.92);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      color: #f8fafc;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', sans-serif;
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5);
      transition: transform 0.16s ease, box-shadow 0.16s ease, border-color 0.16s ease;
      user-select: none;
      -webkit-tap-highlight-color: transparent;
    }
    @media (min-width: 820px) {
      #ha-floating-seasonal-cog {
        top: 9px;
      }
    }
    #ha-floating-seasonal-cog:active {
      transform: scale(0.93);
    }
    #ha-floating-seasonal-cog .cog-svg {
      width: 18px;
      height: 18px;
      color: #f8fafc;
    }
    #ha-floating-seasonal-cog .season-emoji {
      font-size: 15px;
      line-height: 1;
    }
    #ha-floating-seasonal-cog .privacy-dot {
      display: none;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #10b981;
      box-shadow: 0 0 8px #10b981;
      flex-shrink: 0;
    }
    #ha-floating-seasonal-cog[data-privacy-on="1"] .privacy-dot {
      display: inline-block;
    }

    #ha-floating-garland-bar {
      position: fixed;
      top: 108px;
      left: 0;
      right: 0;
      height: 12px;
      z-index: 2147483641;
      pointer-events: none;
      display: flex;
      justify-content: space-around;
      align-items: flex-start;
      overflow: hidden;
    }
    @media (min-width: 820px) {
      #ha-floating-garland-bar {
        top: 54px;
      }
    }
    .garland-bulb {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      margin-top: 1px;
      animation: haBulbTwinkleV26 2.2s infinite ease-in-out alternate;
    }
    @keyframes haBulbTwinkleV26 {
      0% { opacity: 0.45; transform: scale(0.85); }
      100% { opacity: 1; transform: scale(1.15); }
    }

    #ha-holiday-particles-layer {
      position: fixed;
      inset: 0;
      z-index: 2147483640;
      pointer-events: none;
      overflow: hidden;
    }
    .ha-holiday-particle {
      position: absolute;
      top: -36px;
      font-size: 17px;
      opacity: 0.72;
      user-select: none;
      pointer-events: none;
      animation-name: haParticleFallV26;
      animation-timing-function: linear;
      animation-iteration-count: infinite;
    }
    @keyframes haParticleFallV26 {
      0% { transform: translate3d(0, -30px, 0) rotate(0deg); opacity: 0; }
      12% { opacity: 0.76; }
      88% { opacity: 0.65; }
      100% { transform: translate3d(38px, 102vh, 0) rotate(320deg); opacity: 0; }
    }
    .ha-matrix-stream {
      position: absolute;
      top: -260px;
      writing-mode: vertical-rl;
      text-orientation: upright;
      font-family: 'SF Mono', 'JetBrains Mono', 'Cascadia Code', Consolas, monospace;
      font-weight: 700;
      letter-spacing: 2px;
      line-height: 1;
      color: rgba(0, 255, 65, 0.56);
      text-shadow: 0 0 8px rgba(0, 255, 65, 0.65);
      white-space: nowrap;
      user-select: none;
      pointer-events: none;
      animation-name: haMatrixFallV117;
      animation-timing-function: linear;
      animation-iteration-count: infinite;
      -webkit-mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.45) 35%, #000 100%);
      mask-image: linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.45) 35%, #000 100%);
    }
    .ha-matrix-head {
      color: #ecfdf5;
      text-shadow: 0 0 8px #00ff41, 0 0 16px #00ff41;
    }
    @keyframes haMatrixFallV117 {
      0% { transform: translate3d(0, -10vh, 0); opacity: 0; }
      10% { opacity: 0.78; }
      88% { opacity: 0.68; }
      100% { transform: translate3d(0, 130vh, 0); opacity: 0; }
    }

    dialog#ha-seasonal-dialog {
      border: none;
      padding: 0;
      background: transparent;
      max-width: 580px;
      width: calc(100vw - 28px);
      max-height: 88dvh;
      overflow: hidden;
      overscroll-behavior: contain;
      z-index: 2147483647;
    }
    dialog#ha-seasonal-dialog[open] {
      display: flex;
      flex-direction: column;
    }
    dialog#ha-seasonal-dialog::backdrop {
      background: rgba(3, 6, 14, 0.78);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
    }
    .ha-theme-modal-card {
      width: 100%;
      height: 86dvh;
      max-height: inherit;
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: var(--ht-bg-grad, linear-gradient(165deg, #131c31 0%, #0b101d 100%));
      border: 1.5px solid var(--ht-accent, rgba(255, 255, 255, 0.2));
      box-shadow: 0 26px 70px rgba(0, 0, 0, 0.78), 0 0 28px var(--ht-accent-glow, transparent);
      border-radius: 24px;
      padding: 20px;
      color: #f8fafc;
      font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', sans-serif;
      box-sizing: border-box;
    }
    .ha-theme-modal-card * { box-sizing: border-box; }
    .htm-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      margin-bottom: 14px;
      flex-shrink: 0;
    }
    .htm-header > div { min-width: 0; }
    .htm-title {
      margin: 0;
      font-size: 19px;
      font-weight: 800;
      letter-spacing: -0.02em;
      color: #ffffff;
    }
    .htm-sub {
      font-size: 12.5px;
      color: #94a3b8;
      margin-top: 3px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .htm-body {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      -webkit-overflow-scrolling: touch;
      touch-action: pan-y;
      display: flex;
      flex-direction: column;
      padding-right: 2px;
    }
    .htm-close {
      background: rgba(30, 41, 59, 0.9);
      border: 1px solid rgba(148, 163, 184, 0.3);
      color: #e2e8f0;
      width: 34px;
      height: 34px;
      border-radius: 50%;
      font-size: 15px;
      cursor: pointer;
      flex-shrink: 0;
    }
    .htm-toggles-bar {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      margin-bottom: 16px;
    }
    @media (max-width: 500px) {
      .htm-toggles-bar { grid-template-columns: 1fr; }
    }
    .htm-toggle-btn {
      background: rgba(30, 41, 59, 0.65);
      border: 1px solid rgba(148, 163, 184, 0.22);
      border-radius: 14px;
      padding: 10px 13px;
      color: #cbd5e1;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      font-size: 12.5px;
      font-weight: 700;
      cursor: pointer;
    }
    .htm-toggle-btn.on {
      background: rgba(16, 185, 129, 0.16);
      border-color: rgba(16, 185, 129, 0.48);
      color: #f8fafc;
    }
    .htm-pill-state {
      font-size: 11px;
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.7);
      color: #94a3b8;
    }
    .htm-toggle-btn.on .htm-pill-state {
      background: #10b981;
      color: #052e16;
      font-weight: 800;
    }
    .htm-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }
    @media (max-width: 520px) {
      .htm-grid { grid-template-columns: 1fr; }
    }
    .htm-theme-card {
      background: rgba(15, 23, 42, 0.75);
      border: 1.5px solid rgba(148, 163, 184, 0.18);
      border-radius: 16px;
      padding: 12px 14px;
      text-align: left;
      color: #f8fafc;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 12px;
      transition: transform 0.15s ease, border-color 0.15s ease;
    }
    .htm-theme-card.active { border-width: 2px; }
    .htm-emoji-box {
      width: 42px;
      height: 42px;
      border-radius: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 22px;
      flex-shrink: 0;
    }
    .htm-card-name {
      font-size: 13.5px;
      font-weight: 800;
      color: #ffffff;
    }
    .htm-card-sub {
      font-size: 11px;
      color: #94a3b8;
      margin-top: 2px;
      line-height: 1.3;
    }
    .htm-tabs {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      background: rgba(15, 23, 42, 0.72);
      border: 1px solid rgba(148, 163, 184, 0.22);
      border-radius: 14px;
      padding: 5px;
      margin-bottom: 16px;
      flex-shrink: 0;
    }
    .htm-tab-btn {
      appearance: none;
      border: 1px solid transparent;
      background: transparent;
      color: #94a3b8;
      border-radius: 10px;
      padding: 9px 12px;
      font-size: 13px;
      font-weight: 800;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
    }
    .htm-tab-btn.active { color: #ffffff; }
    .htm-auto-card { width: 100%; margin-bottom: 12px; }
    .htm-subtabs {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 6px;
      background: rgba(15, 23, 42, 0.72);
      border: 1px solid rgba(148, 163, 184, 0.22);
      border-radius: 13px;
      padding: 4px;
      margin-bottom: 12px;
    }
    .htm-subtab-btn {
      appearance: none;
      border: 1px solid transparent;
      background: transparent;
      color: #94a3b8;
      border-radius: 9px;
      padding: 8px 6px;
      font-size: 12.5px;
      font-weight: 800;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
      white-space: nowrap;
    }
    .htm-subtab-btn.active { color: #ffffff; }
    .htm-subtab-count {
      font-size: 10px;
      font-weight: 800;
      padding: 1px 6px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.18);
      color: inherit;
      line-height: 1.4;
    }
    .htm-subtab-btn.active .htm-subtab-count {
      background: rgba(255, 255, 255, 0.22);
      color: #ffffff;
    }
    .htm-subtab-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .htm-ctrl-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 10px;
      margin-bottom: 16px;
    }
    .htm-ctrl-btn {
      appearance: none;
      background: rgba(15, 23, 42, 0.78);
      border: 1.5px solid rgba(148, 163, 184, 0.22);
      border-radius: 16px;
      padding: 13px 14px;
      color: #f8fafc;
      cursor: pointer;
      text-align: left;
      display: flex;
      align-items: center;
      gap: 12px;
      transition: transform 0.12s ease, border-color 0.15s ease, background 0.15s ease;
    }
    .htm-ctrl-btn:hover:not(:disabled) {
      background: rgba(30, 41, 59, 0.88);
      border-color: rgba(148, 163, 184, 0.42);
    }
    .htm-ctrl-btn:focus:not(:focus-visible) { outline: none; }
    .htm-ctrl-btn:active { transform: scale(0.98); }
    .htm-ctrl-btn.primary {
      grid-column: 1 / -1;
      background: rgba(30, 41, 59, 0.92);
    }
    .htm-ctrl-btn.privacy-toggle {
      justify-content: space-between;
    }
    .htm-ctrl-btn.privacy-toggle.on {
      background: rgba(16, 185, 129, 0.16);
      border-color: rgba(16, 185, 129, 0.52);
      box-shadow: 0 0 18px rgba(16, 185, 129, 0.22);
    }
    .htm-ctrl-btn.privacy-toggle .htm-ctrl-left {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }
    .htm-ctrl-btn.privacy-toggle .htm-pill-state {
      flex-shrink: 0;
      font-size: 11px;
      font-weight: 800;
      padding: 4px 10px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.78);
      border: 1px solid rgba(148, 163, 184, 0.25);
      color: #94a3b8;
    }
    .htm-ctrl-btn.privacy-toggle.on .htm-pill-state {
      background: #10b981;
      border-color: #34d399;
      color: #052e16;
    }
    .htm-ctrl-btn:disabled { opacity: 0.6; cursor: wait; }
    .htm-ctrl-icon {
      width: 40px;
      height: 40px;
      border-radius: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 20px;
      flex-shrink: 0;
      background: rgba(51, 65, 85, 0.65);
    }
    .htm-status-bar {
      background: rgba(15, 23, 42, 0.7);
      border: 1px solid rgba(148, 163, 184, 0.2);
      border-radius: 12px;
      padding: 9px 12px;
      margin-bottom: 14px;
      font-size: 12px;
      color: #cbd5e1;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .htm-section-lbl {
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: #94a3b8;
      margin: 6px 2px 8px;
    }
    .htm-nav-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
      margin-bottom: 14px;
    }
    .htm-nav-pill {
      appearance: none;
      background: rgba(30, 41, 59, 0.72);
      border: 1px solid rgba(148, 163, 184, 0.22);
      border-radius: 999px;
      padding: 6px 11px;
      color: #e2e8f0;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
    }
    .htm-nav-pill.current { color: #ffffff; }
    .htm-meta-strip {
      font-size: 11px;
      color: #64748b;
      text-align: center;
      margin-top: auto;
      padding-top: 12px;
      border-top: 1px solid rgba(148, 163, 184, 0.14);
    }
  `;

  // === Navigation, Auto-Upgrade & Version Catalogs ===

  const QUICK_NAV_ITEMS = [
    { label: '🏠 Overview', path: '/lovelace' },
    { label: '📺 Remote', path: '/dashboard-roku' },
    { label: '📷 Cameras', path: '/dashboard-cameras' },
    { label: '📅 Calendar', path: '/dashboard-calendar' },
    { label: '🛒 Shopping', path: '/dashboard-shopping' },
    { label: '📖 Meals', path: '/dashboard-meals' },
    { label: '🗺️ 3D Map', path: '/map' },
    { label: '🎵 Music', path: '/dashboard-music' },
    { label: '🤖 Cleaning', path: '/dashboard-cleaning' },
    { label: '🚗 Vehicles', path: '/dashboard-vehicles' },
    { label: '🚌 School', path: '/dashboard-school' },
    { label: '🎮 Games', path: '/dashboard-games' },
    { label: '🌐 Network', path: '/dashboard-network' },
    { label: '🛡️ Security', path: '/dashboard-security' },
    { label: '🔐 Admin', path: '/dashboard-admin', adminOnly: true },
  ];

  const TAG_TO_FILE = {
    'UNIFIED-HOME-OVERVIEW': 'unified-home-overview.js',
    'UNIFIED-CALENDAR-HUB': 'unified-calendar-hub.js',
    'UNIFIED-CAMERAS-HUB': 'unified-cameras-hub.js',
    'UNIFIED-MEDIA-REMOTE': 'unified-media-remote.js',
    'UNIFIED-MUSIC-HUB': 'unified-music-hub.js',
    'UNIFIED-CLEANING-HUB': 'unified-cleaning-hub.js',
    'UNIFIED-VEHICLE-HUB': 'unified-vehicle-hub.js',
    'UNIFIED-SCHOOL-HUB': 'unified-school-hub.js',
    'UNIFIED-SHOPPING-HUB': 'unified-shopping-hub.js',
    'UNIFIED-MEALS-HUB': 'unified-meals-hub.js',
    'UNIFIED-HOUSE-3D-MAP': 'unified-house-3d-map.js',
    'UNIFIED-NETWORK-HUB': 'unified-network-hub.js',
    'UNIFIED-SECURITY-HUB': 'unified-security-hub.js',
    'UNIFIED-GAMES-HUB': 'unified-games-hub.js',
    'UNIFIED-ADMIN-HUB': 'unified-admin-hub.js',
  };

  const CORE_AUTO_UPGRADE_CHECKS = [
    ['ha-modal-core.js', '__hubModalCoreVer'],
    ['hub-core.js', '__hubCoreVer'],
    ['ha-seasonal-themes.js', '__haSeasonalThemeVer'],
    ['hub-sidebar.js', '__hubSidebarVer'],
    ['hub-shell.js', '__hubShellVer'],
    ['hub-privacy.js', '__hubPrivacyVer'],
    ['hub-settings-ui.js', '__hubSettingsUiVer'],
    ['hub-api.js', '__hubApiVer'],
    ['hub-assist.js', '__hubAssistVer'],
  ];

  const DASHBOARD_AUTO_UPGRADE_CHECKS = [
    ['unified-media-remote.js', '__unifiedMediaRemoteVer'],
    ['unified-house-3d-map.js', '__unifiedHouseMapVer'],
    ['unified-cameras-hub.js', '__unifiedCamerasHubVer'],
    ['unified-home-overview.js', '__unifiedHomeOverviewVer'],
    ['unified-calendar-hub.js', '__unifiedCalendarHubVer'],
    ['unified-cleaning-hub.js', '__unifiedCleaningHubVer'],
    ['unified-music-hub.js', '__unifiedMusicHubVer'],
    ['unified-network-hub.js', '__unifiedNetworkHubVer'],
    ['unified-security-hub.js', '__unifiedSecurityHubVer'],
    ['unified-school-hub.js', '__unifiedSchoolHubVer'],
    ['unified-shopping-hub.js', '__unifiedShoppingHubVer'],
    ['unified-meals-hub.js', '__unifiedMealsHubVer'],
    ['unified-vehicle-hub.js', '__unifiedVehicleHubVer'],
    ['unified-games-hub.js', '__unifiedGamesHubVer'],
    ['unified-admin-hub.js', '__unifiedAdminHubVer'],
  ];

  const DASHBOARD_VERSION_PROPS = [
    ['UNIFIED-MEDIA-REMOTE', 'Remote', '_mediaRemoteVersion'],
    ['UNIFIED-HOME-OVERVIEW', 'Overview', '_overviewVersion'],
    ['UNIFIED-CAMERAS-HUB', 'Cameras', '_camerasHubVersion'],
    ['UNIFIED-CALENDAR-HUB', 'Calendar', '_calendarHubVersion'],
    ['UNIFIED-CLEANING-HUB', 'Cleaning', '_cleaningHubVersion'],
    ['UNIFIED-HOUSE-3D-MAP', '3D Map', '_houseMapVersion'],
    ['UNIFIED-MUSIC-HUB', 'Music', '_musicHubVersion'],
    ['UNIFIED-SCHOOL-HUB', 'School', '_schoolHubVersion'],
    ['UNIFIED-SHOPPING-HUB', 'Shopping', '_shoppingHubVersion'],
    ['UNIFIED-MEALS-HUB', 'Meals', '_mealsHubVersion'],
    ['UNIFIED-NETWORK-HUB', 'Network', '_networkHubVersion'],
    ['UNIFIED-SECURITY-HUB', 'Security', '_securityHubVersion'],
    ['UNIFIED-VEHICLE-HUB', 'Vehicles', '_vehicleHubVersion'],
    ['UNIFIED-GAMES-HUB', 'Games', '_gamesHubVersion'],
    ['UNIFIED-ADMIN-HUB', 'Admin', '_adminHubVersion'],
  ];

  // === Dashboard Discovery & Hot-Import Helpers ===

  function extractVer(url) {
    const m = String(url || '').match(/[?&]v=(\d+)/);
    return m ? Number.parseInt(m[1], 10) : 0;
  }

  /** Traverse document and shadow roots to locate all currently mounted custom Home Hub dashboards. */
  function findMountedDashboards() {
    const dashTags = new Set(Object.keys(TAG_TO_FILE));
    const found = [];
    const walk = (rootNode) => {
      if (!rootNode || !rootNode.querySelectorAll) return;
      for (const el of rootNode.querySelectorAll('*')) {
        if (dashTags.has(el.tagName)) found.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(document);
    return found;
  }

  /**
   * Dynamically ES-import newer core or already-loaded dashboard modules reported by `theme_hub`,
   * deduplicating in-flight/completed versioned imports via window flags.
   */
  function autoImportNewerResources(resMap) {
    if (!resMap || typeof resMap !== 'object') return;
    for (const [fname, verKey] of CORE_AUTO_UPGRADE_CHECKS) {
      const u = resMap[fname];
      const v = extractVer(u);
      const cur = window[verKey] || 0;
      if (u && v > cur && !window[`__autoUpCore_${fname}_${v}`]) {
        window[`__autoUpCore_${fname}_${v}`] = true;
        import(u).catch(() => {
          window[`__autoUpCore_${fname}_${v}`] = false;
        });
      }
    }
    for (const [fname, winKey] of DASHBOARD_AUTO_UPGRADE_CHECKS) {
      const u = resMap[fname];
      const v = extractVer(u);
      const cur = window[winKey] || 0;
      if (u && cur > 0 && v > cur && !window[`__autoUp_${fname}_${v}`]) {
        window[`__autoUp_${fname}_${v}`] = true;
        import(u).catch(() => {
          window[`__autoUp_${fname}_${v}`] = false;
        });
      }
    }
  }

  // === HubSettingsOverlay Controller ===

  /**
   * Manages the floating settings pill, holiday string-lights garland, particle/Matrix rain layer,
   * and the scroll-preserving `<dialog>` settings & theme picker modal.
   */
  class HubSettingsOverlay {
    constructor() {
      this._snapshot = null;
      this._headerMetrics = { menuRect: null, headerBottom: null };
      this._modalOpen = false;
      this._modalTab = 'controls';
      this._themeCategory = null;
      this._ctrlStatus = '';
      this._ctrlBusy = false;
      this._bgScrollLocked = false;
      this._lastModalSig = '';
      this._lastModalContext = '';
    }

    _resolveSnapshot(snap = null) {
      if (snap && snap.theme) return snap;
      if (this._snapshot && this._snapshot.theme) return this._snapshot;
      if (window.HubTheme && typeof window.HubTheme.getSnapshot === 'function') {
        return window.HubTheme.getSnapshot();
      }
      return null;
    }

    ensureRootOverlay() {
      if (document.getElementById('ha-seasonal-root-v26')) return document.getElementById('ha-seasonal-root-v26');
      if (!document.body) return null;

      const root = document.createElement('div');
      root.id = 'ha-seasonal-root-v26';
      root.innerHTML = `
        <style>${OVERLAY_CSS}</style>
        <button id="ha-floating-seasonal-cog" title="Dashboard Settings &amp; Themes">
          <span class="season-emoji" id="ha-floating-cog-emoji">✨</span>
          <span class="privacy-dot" id="ha-floating-cog-privacy-dot" title="Privacy Mode Active"></span>
          ${COG_SVG}
        </button>
        <div id="ha-floating-garland-bar"></div>
        <div id="ha-holiday-particles-layer"></div>
        <dialog id="ha-seasonal-dialog"></dialog>
      `;
      document.body.appendChild(root);

      const floatCog = document.getElementById('ha-floating-seasonal-cog');
      if (floatCog) {
        floatCog.addEventListener('click', (e) => {
          e.stopPropagation();
          e.preventDefault();
          this.openModal();
        });
      }

      const dlg = document.getElementById('ha-seasonal-dialog');
      if (dlg && !dlg._hubDialogBound) {
        dlg._hubDialogBound = true;
        dlg.addEventListener('close', () => {
          this._modalOpen = false;
          this._lastModalSig = '';
          this._lastModalContext = '';
          this._setBackgroundScrollLocked(false);
        });
        dlg.addEventListener('cancel', () => {
          this._modalOpen = false;
          this._lastModalSig = '';
          this._lastModalContext = '';
          this._setBackgroundScrollLocked(false);
        });
        dlg.addEventListener('click', (e) => {
          if (e.target === dlg || e.target.closest('[data-close-modal]')) {
            this.closeModal();
            return;
          }
          const tabBtn = e.target.closest('[data-settings-tab]');
          if (tabBtn) {
            this._modalTab = tabBtn.getAttribute('data-settings-tab') || 'controls';
            if (this._modalTab === 'themes' && !this._themeCategory) {
              const snap = this._resolveSnapshot();
              this._themeCategory = (snap && snap.theme && snap.theme.category) || 'holidays';
            }
            this._renderModal();
            return;
          }
          const catBtn = e.target.closest('[data-theme-cat]');
          if (catBtn) {
            this._themeCategory = catBtn.getAttribute('data-theme-cat') || 'holidays';
            this._renderModal();
            return;
          }
          const refreshBtn = e.target.closest('[data-ctrl-action]');
          if (refreshBtn) {
            const act = refreshBtn.getAttribute('data-ctrl-action');
            if (act === 'refresh-soft') void this._runDashboardRefresh('soft');
            else if (act === 'refresh-hard') void this._runDashboardRefresh('hard');
            else if (act === 'refresh-backend') void this._runDashboardRefresh('backend');
            else if (act === 'refresh-entities') void this._runDashboardRefresh('entities');
            return;
          }
          const navBtn = e.target.closest('[data-nav-path]');
          if (navBtn) {
            this._navigateTo(navBtn.getAttribute('data-nav-path'));
            return;
          }
          const themeBtn = e.target.closest('[data-select-theme]');
          if (themeBtn && window.HubTheme) {
            window.HubTheme.setConfig({ theme: themeBtn.getAttribute('data-select-theme') });
            return;
          }
          if (e.target.closest('[data-toggle-privacy]')) {
            this._togglePrivacyMode();
            return;
          }
          if (e.target.closest('[data-toggle-garland]') && window.HubTheme) {
            const cur = window.HubTheme.getConfig();
            window.HubTheme.setConfig({ garland: !cur.garland });
            return;
          }
          if (e.target.closest('[data-toggle-particles]') && window.HubTheme) {
            const cur = window.HubTheme.getConfig();
            window.HubTheme.setConfig({ particles: !cur.particles });
          }
        });
      }
      return root;
    }

    _setBackgroundScrollLocked(locked, targetDlg = null) {
      if (window.HubModal) {
        const activeDlg = targetDlg
          || (document.getElementById('ha-seasonal-dialog')?.open
            ? document.getElementById('ha-seasonal-dialog')
            : (this._modalOpen ? document.getElementById('ha-seasonal-dialog') : null));
        window.HubModal.setModalOpen('ha-theme-dialog', Boolean(locked), activeDlg, () => {
          if (this._modalOpen) this.closeModal();
        });
        this._bgScrollLocked = Boolean(locked);
        return;
      }
      this._bgScrollLocked = Boolean(locked);
      if (document.documentElement) document.documentElement.style.overflow = locked ? 'hidden' : '';
      if (document.body) document.body.style.overflow = locked ? 'hidden' : '';
    }

    openModal() {
      this.ensureRootOverlay();
      this._modalOpen = true;
      this._modalTab = 'controls';
      this._themeCategory = null;
      this._ctrlStatus = '';
      this._lastModalSig = '';
      this._lastModalContext = '';
      this._renderModal();
      this._setBackgroundScrollLocked(true, document.getElementById('ha-seasonal-dialog'));
    }

    closeModal() {
      this._modalOpen = false;
      this._lastModalSig = '';
      this._lastModalContext = '';
      this._setBackgroundScrollLocked(false);
      this._renderModal();
    }

    _setControlStatus(msg, busy = false) {
      this._ctrlStatus = msg;
      this._ctrlBusy = busy;
      this._renderModal();
    }

    _navigateTo(path) {
      this.closeModal();
      try {
        window.history.pushState(null, '', path);
        window.dispatchEvent(new Event('location-changed'));
      } catch (_) {
        window.location.href = path;
      }
    }

    /** Execute a dashboard refresh (`soft`, `hard` cache-bust, `backend` hot-reload, or `entities` redraw). */
    async _runDashboardRefresh(mode = 'soft') {
      if (this._ctrlBusy) return;
      try {
        if (mode === 'hard') {
          this._setControlStatus('Clearing browser caches and reloading...', true);
          try {
            if (window.caches && typeof window.caches.keys === 'function') {
              const keys = await window.caches.keys();
              await Promise.all(keys.map((k) => window.caches.delete(k)));
            }
          } catch (_) {}
          try {
            if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
              const regs = await navigator.serviceWorker.getRegistrations();
              await Promise.all(regs.map((r) => r.update().catch(() => {})));
            }
          } catch (_) {}
          const u = new URL(window.location.href);
          u.searchParams.set('_r', String(Date.now()));
          window.location.replace(u.toString());
          return;
        }

        if (mode === 'backend') {
          this._setControlStatus('Reloading Home Assistant resources...', true);
          if (window.HubApi && typeof window.HubApi.get === 'function') {
            await window.HubApi.get('watch_remote', { reload: 1, cmd: 'status' }).catch(() => {});
          } else {
            await fetch(`/api/home_hub/status?reload=1&action=watch_remote&cmd=status&_t=${Date.now()}`).catch(() => {});
          }
        } else if (mode === 'entities') {
          this._setControlStatus('Refreshing live entities & active view...', true);
        } else {
          this._setControlStatus('Pulling latest dashboard modules...', true);
        }

        if (mode !== 'entities') {
          let json = null;
          if (window.HubTheme && typeof window.HubTheme.syncFromServer === 'function') {
            json = await window.HubTheme.syncFromServer();
          } else if (window.HubApi && typeof window.HubApi.get === 'function') {
            json = await window.HubApi.get('theme_hub', { cmd: 'status' });
          }
          if (json && json.resources && typeof json.resources === 'object') {
            const imports = [];
            for (const [fname, verKey] of CORE_AUTO_UPGRADE_CHECKS) {
              const u = json.resources[fname];
              if (u && extractVer(u) > (window[verKey] || 0)) {
                imports.push(import(u).catch(() => {}));
              }
            }
            const mounted = findMountedDashboards();
            const filesToLoad = new Set();
            mounted.forEach((el) => {
              if (TAG_TO_FILE[el.tagName]) filesToLoad.add(TAG_TO_FILE[el.tagName]);
            });
            filesToLoad.forEach((f) => {
              const u = json.resources[f];
              if (u) imports.push(import(u).catch(() => {}));
            });
            await Promise.all(imports);
          }
        }

        const mounted = findMountedDashboards();
        for (const el of mounted) {
          try {
            if ('_lastSignature' in el) el._lastSignature = '';
            if (typeof el._fetchLiveRokuApps === 'function' && el._activeRoom) {
              el._fetchLiveRokuApps(el._activeRoom, true);
            }
            if (typeof el._updateUI === 'function') el._updateUI();
            else if (typeof el._render === 'function') el._render();
            el.dispatchEvent(new CustomEvent('ll-rebuild', { bubbles: true, composed: true }));
          } catch (_) {}
        }

        if (mode === 'soft') {
          this._setControlStatus('Dashboard refreshed with latest modules.', false);
        } else if (mode === 'backend') {
          this._setControlStatus('HA resources synced & active view refreshed.', false);
        } else {
          this._setControlStatus('Live entities & view refreshed.', false);
        }
      } catch (err) {
        this._setControlStatus(`Refresh failed: ${err && err.message ? err.message : 'unknown error'}`, false);
      }
    }

    _isPrivacyEnabled() {
      if (window.HubPrivacy && typeof window.HubPrivacy.isEnabled === 'function') {
        return Boolean(window.HubPrivacy.isEnabled());
      }
      try {
        return window.localStorage.getItem('hub_privacy_mode_v1') === '1';
      } catch (_) {
        return false;
      }
    }

    _togglePrivacyMode() {
      let enabled = false;
      if (window.HubPrivacy && typeof window.HubPrivacy.toggle === 'function') {
        enabled = Boolean(window.HubPrivacy.toggle());
      } else {
        enabled = !this._isPrivacyEnabled();
        try { window.localStorage.setItem('hub_privacy_mode_v1', enabled ? '1' : '0'); } catch (_) {}
      }
      this._syncPrivacyIndicator(enabled);
      if (window.HubCore && typeof window.HubCore.toast === 'function') {
        window.HubCore.toast(
          enabled
            ? '🙈 Privacy Mode ON — IPs, names, areas & bus #s hidden'
            : '👁️ Privacy Mode OFF — all fields restored',
          { tone: enabled ? 'success' : 'info', duration: 2400 }
        );
      }
      if (this._modalOpen) {
        this._renderModal();
      }
    }

    _syncPrivacyIndicator(enabled = null) {
      const isOn = enabled === null ? this._isPrivacyEnabled() : Boolean(enabled);
      const floatCog = document.getElementById('ha-floating-seasonal-cog');
      if (floatCog) {
        if (isOn) floatCog.setAttribute('data-privacy-on', '1');
        else floatCog.removeAttribute('data-privacy-on');
      }
    }

    _getLoadedVersionsSummary() {
      const parts = [`Themes v${window.__haSeasonalThemeVer || 140}`];
      if (window.__hubSidebarVer) parts.push(`Sidebar v${window.__hubSidebarVer}`);
      if (window.__hubShellVer) parts.push(`Shell v${window.__hubShellVer}`);
      if (window.__hubPrivacyVer) parts.push(`Privacy v${window.__hubPrivacyVer}`);
      const apiVer = window.__hubApiVer || (window.HubApi && window.HubApi.VERSION);
      if (apiVer) parts.push(`API v${apiVer}`);
      if (window.__hubAssistVer) parts.push(`Assist v${window.__hubAssistVer}`);

      const mounted = findMountedDashboards();
      for (const el of mounted) {
        const hit = DASHBOARD_VERSION_PROPS.find(([tag]) => tag === el.tagName);
        if (hit && el[hit[2]]) {
          parts.unshift(`${hit[1]} v${el[hit[2]]}`);
        }
      }
      return parts.join(' · ');
    }

    _renderModal() {
      const dlg = document.getElementById('ha-seasonal-dialog');
      if (!dlg) return;
      if (!this._modalOpen) {
        if (dlg.open) dlg.close();
        return;
      }

      const snap = this._resolveSnapshot();
      const hubTheme = window.HubTheme;
      if (!snap || !hubTheme) return;

      const eff = snap.theme;
      const cfg = snap.config;
      const autoResolved = snap.autoTheme || eff;
      const activeTab = this._modalTab === 'themes' ? 'themes' : 'controls';
      const curPath = window.location.pathname || '/';

      const allThemes = Object.values(hubTheme.THEMES);
      const categories = hubTheme.THEME_CATEGORIES || [];
      const activeCat = categories.some((c) => c.id === this._themeCategory)
        ? this._themeCategory
        : ((eff && eff.category) || 'holidays');
      const selectedManualCat = cfg.theme !== 'auto' && hubTheme.THEMES[cfg.theme]
        ? hubTheme.THEMES[cfg.theme].category
        : null;
      const autoEntry = {
        id: 'auto',
        name: `Auto-Holiday (${autoResolved.name.split(' ')[0]})`,
        subtitle: `Follows calendar date · Currently ${autoResolved.emoji} ${autoResolved.name}`,
        emoji: '✨',
        accentPrimary: autoResolved.accentPrimary,
        accentGradient: autoResolved.accentGradient,
      };
      const catThemes = allThemes.filter((t) => t.category === activeCat);

      const isRestricted = Boolean(window.HubAccess && window.HubAccess.isRestricted && window.HubAccess.isRestricted());
      const curAccessUser = (window.HubAccess && typeof window.HubAccess.getCurrentUser === 'function')
        ? window.HubAccess.getCurrentUser()
        : null;
      const isAdminUser = Boolean(curAccessUser && (curAccessUser.isAdmin || curAccessUser.isOwner));
      const canUsePrivacy = !(window.HubAccess && typeof window.HubAccess.canUsePrivacyMode === 'function')
        || Boolean(window.HubAccess.canUsePrivacyMode());
      const effectiveActiveTab = activeTab;

      const quickNavItems = QUICK_NAV_ITEMS.filter((it) => {
        if (it.adminOnly && !isAdminUser) return false;
        if (isRestricted && window.HubAccess && typeof window.HubAccess.isAllowedPath === 'function') {
          return window.HubAccess.isAllowedPath(it.path, false);
        }
        return true;
      });

      const privacyOn = this._isPrivacyEnabled();
      const controlsHtml = `
        ${this._ctrlStatus ? `<div class="htm-status-bar"><span>${this._ctrlBusy ? '⏳ ' : '✅ '}${this._ctrlStatus}</span></div>` : ''}
        <div class="htm-ctrl-grid">
          ${canUsePrivacy ? `
          <button class="htm-ctrl-btn privacy-toggle ${privacyOn ? 'on' : ''}" data-toggle-privacy="1" data-privacy-exempt="1" aria-pressed="${privacyOn ? 'true' : 'false'}">
            <div class="htm-ctrl-left">
              <div class="htm-ctrl-icon" style="${privacyOn ? 'background:rgba(16,185,129,0.28);' : ''}">${privacyOn ? '🙈' : '👁️'}</div>
              <div>
                <div class="htm-card-name">Hide IPs, Names &amp; Areas</div>
                <div class="htm-card-sub">Screenshot mode · masks IPs, MACs, hostnames, names, areas &amp; bus numbers on all views</div>
              </div>
            </div>
            <span class="htm-pill-state">${privacyOn ? 'ON' : 'OFF'}</span>
          </button>
          ` : ''}

          <button class="htm-ctrl-btn" data-ctrl-action="refresh-soft" ${this._ctrlBusy ? 'disabled' : ''}>
            <div class="htm-ctrl-icon">🔄</div>
            <div>
              <div class="htm-card-name">Refresh Dashboard</div>
              <div class="htm-card-sub">Updates device status and loads any new changes</div>
            </div>
          </button>

          <button class="htm-ctrl-btn" data-ctrl-action="refresh-hard" ${this._ctrlBusy ? 'disabled' : ''}>
            <div class="htm-ctrl-icon">🧹</div>
            <div>
              <div class="htm-card-name">Full Reload</div>
              <div class="htm-card-sub">Clears saved cache and reloads the page if something looks stuck</div>
            </div>
          </button>
        </div>

        <div class="htm-section-lbl">Jump to Dashboard</div>
        <div class="htm-nav-pills">
          ${quickNavItems.map((it) => {
            const isCur = curPath === it.path || (it.path === '/lovelace' && (curPath === '/' || curPath.startsWith('/lovelace') || curPath.startsWith('/home')));
            return `<button class="htm-nav-pill ${isCur ? 'current' : ''}" data-nav-path="${it.path}" style="${isCur ? `background:${eff.accentGradient};border-color:${eff.accentPrimary};` : ''}">${it.label}</button>`;
          }).join('')}
        </div>

        <div class="htm-meta-strip">${this._getLoadedVersionsSummary()}</div>
      `;

      const isAutoAct = cfg.theme === 'auto';
      const themesHtml = `
        <div class="htm-toggles-bar">
          <button class="htm-toggle-btn ${cfg.garland ? 'on' : ''}" data-toggle-garland="1">
            <span>💡 Holiday Header String Lights</span>
            <span class="htm-pill-state">${cfg.garland ? 'ON' : 'OFF'}</span>
          </button>
          <button class="htm-toggle-btn ${cfg.particles ? 'on' : ''}" data-toggle-particles="1">
            <span>❄️ Falling Holiday Effects</span>
            <span class="htm-pill-state">${cfg.particles ? 'ON' : 'OFF'}</span>
          </button>
        </div>

        <button class="htm-theme-card htm-auto-card ${isAutoAct ? 'active' : ''}"
          data-select-theme="auto"
          style="${isAutoAct ? `border-color:${autoEntry.accentPrimary};box-shadow:0 0 20px ${eff.accentGlow};background:rgba(30,41,59,0.92);` : ''}">
          <div class="htm-emoji-box" style="background:${autoEntry.accentGradient};">
            ${autoEntry.emoji}
          </div>
          <div>
            <div class="htm-card-name">${autoEntry.name} ${isAutoAct ? '✓' : ''}</div>
            <div class="htm-card-sub">${autoEntry.subtitle}</div>
          </div>
        </button>

        <div class="htm-subtabs" role="tablist" aria-label="Theme Categories">
          ${categories.map((cat) => {
            const isCatAct = activeCat === cat.id;
            const count = allThemes.filter((t) => t.category === cat.id).length;
            const hasActiveManual = selectedManualCat === cat.id && !isCatAct;
            return `
              <button class="htm-subtab-btn ${isCatAct ? 'active' : ''}"
                data-theme-cat="${cat.id}"
                style="${isCatAct ? `background:${eff.accentGradient};border-color:${eff.accentPrimary};` : ''}">
                <span>${cat.emoji}</span>
                <span>${cat.label}</span>
                <span class="htm-subtab-count">${count}</span>
                ${hasActiveManual ? `<span class="htm-subtab-dot" style="background:${eff.accentPrimary};box-shadow:0 0 8px ${eff.accentPrimary};"></span>` : ''}
              </button>
            `;
          }).join('')}
        </div>

        <div class="htm-grid">
          ${catThemes.map((t) => {
            const isAct = cfg.theme === t.id;
            return `
              <button class="htm-theme-card ${isAct ? 'active' : ''}"
                data-select-theme="${t.id}"
                style="${isAct ? `border-color:${t.accentPrimary};box-shadow:0 0 20px ${eff.accentGlow};background:rgba(30,41,59,0.92);` : ''}">
                <div class="htm-emoji-box" style="background:${t.accentGradient};">
                  ${t.emoji}
                </div>
                <div>
                  <div class="htm-card-name">${t.name} ${isAct ? '✓' : ''}</div>
                  <div class="htm-card-sub">${t.subtitle}</div>
                </div>
              </button>
            `;
          }).join('')}
        </div>
      `;

      const esc = (window.HubCore && typeof window.HubCore.esc === 'function')
        ? window.HubCore.esc
        : (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      const curUser = (hubTheme.getCurrentUser && hubTheme.getCurrentUser()) || (snap.userId ? { id: snap.userId, name: snap.userName } : null);
      const themesSubtitle = curUser && curUser.name
        ? `Personal theme for ${esc(curUser.name)} · synced to your profile only`
        : 'Personal seasonal &amp; holiday styling for your profile';

      const verSummary = effectiveActiveTab === 'controls' ? this._getLoadedVersionsSummary() : '';
      const modalSig = [
        effectiveActiveTab,
        activeCat,
        eff.id,
        cfg.theme,
        cfg.garland ? '1' : '0',
        cfg.particles ? '1' : '0',
        privacyOn ? '1' : '0',
        autoResolved.id,
        curPath,
        this._ctrlStatus,
        this._ctrlBusy ? '1' : '0',
        isRestricted ? '1' : '0',
        canUsePrivacy ? '1' : '0',
        isAdminUser ? '1' : '0',
        quickNavItems.map((i) => i.path).join(','),
        (curUser && curUser.name) || '',
        verSummary,
      ].join('|');

      // Skip full innerHTML redraw when visible state signature is unchanged to avoid flicker & scroll jitter
      if (dlg.open && this._lastModalSig === modalSig) {
        return;
      }

      // Preserve scroll position when re-rendering within the same tab/category (e.g. selecting a theme card)
      const modalContext = `${effectiveActiveTab}|${activeCat}`;
      const prevBody = dlg.querySelector('.htm-body');
      const preserveScrollTop = (dlg.open && this._lastModalContext === modalContext && prevBody)
        ? (prevBody.scrollTop || 0)
        : 0;

      dlg.innerHTML = `
        <div class="ha-theme-modal-card" style="border-color:${eff.accentPrimary};">
          <div class="htm-header">
            <div>
              <h3 class="htm-title">⚙️ Dashboard Settings</h3>
              <div class="htm-sub">${effectiveActiveTab === 'controls' ? 'Dashboard refresh &amp; quick navigation' : themesSubtitle}</div>
            </div>
            <button class="htm-close" data-close-modal="1">✖</button>
          </div>

          <div class="htm-tabs">
            <button class="htm-tab-btn ${effectiveActiveTab === 'controls' ? 'active' : ''}" data-settings-tab="controls" style="${effectiveActiveTab === 'controls' ? `background:${eff.accentGradient};border-color:${eff.accentPrimary};` : ''}">
              <span>🎛️</span><span>Controls</span>
            </button>
            <button class="htm-tab-btn ${effectiveActiveTab === 'themes' ? 'active' : ''}" data-settings-tab="themes" style="${effectiveActiveTab === 'themes' ? `background:${eff.accentGradient};border-color:${eff.accentPrimary};` : ''}">
              <span>${eff.emoji}</span><span>Themes</span>
            </button>
          </div>

          <div class="htm-body">
            ${effectiveActiveTab === 'controls' ? controlsHtml : themesHtml}
          </div>
        </div>
      `;

      this._lastModalSig = modalSig;
      this._lastModalContext = modalContext;

      if (!dlg.open) {
        try { dlg.showModal(); } catch (_) { dlg.setAttribute('open', ''); }
      }
      const nextBody = dlg.querySelector('.htm-body');
      if (nextBody) {
        nextBody.scrollTop = preserveScrollTop;
      }
    }

    /** Align floating settings pill, Assist buttons, and garland bar to measured header geometry without re-rendering the modal. */
    _syncFloatingChrome(snapshot = null) {
      const snap = this._resolveSnapshot(snapshot);
      if (!snap || !snap.theme) return;
      this._snapshot = snap;

      const rootOverlay = this.ensureRootOverlay();
      if (!rootOverlay) return;

      const t = snap.theme;
      const metrics = (this._headerMetrics && (this._headerMetrics.menuRect || this._headerMetrics.headerBottom))
        ? this._headerMetrics
        : ((window.HubShell && window.HubShell.getHeaderMetrics) ? window.HubShell.getHeaderMetrics() : {});
      const { menuRect, headerBottom } = metrics || {};

      const isIOSOrMobile = window.innerWidth <= 800 || /iPhone|iPad|iPod/i.test(navigator.userAgent || '');
      const minCogTop = isIOSOrMobile ? 60 : 8;
      const minGarlandTop = isIOSOrMobile ? 104 : 52;

      const floatCog = document.getElementById('ha-floating-seasonal-cog');
      const floatEmoji = document.getElementById('ha-floating-cog-emoji');
      if (floatCog && floatEmoji) {
        if (floatEmoji.textContent !== t.emoji) floatEmoji.textContent = t.emoji;
        if (floatCog.style.borderColor !== t.accentPrimary) floatCog.style.borderColor = t.accentPrimary;
        const nextShadow = `0 4px 16px ${t.accentGlow}`;
        if (floatCog.style.boxShadow !== nextShadow) floatCog.style.boxShadow = nextShadow;
        let nextTop;
        if (menuRect && menuRect.height > 0 && menuRect.top > 0) {
          nextTop = `${Math.max(minCogTop, Math.round(menuRect.top + (menuRect.height - 38) / 2))}px`;
        } else if (headerBottom && headerBottom > 40) {
          nextTop = `${Math.max(minCogTop, Math.round(headerBottom - 47))}px`;
        } else {
          nextTop = `${isIOSOrMobile ? 64 : 9}px`;
        }
        if (floatCog.style.top !== nextTop) floatCog.style.top = nextTop;
      }
      this._syncPrivacyIndicator();
      if (window.HubAssist && typeof window.HubAssist.syncPosition === 'function') {
        window.HubAssist.syncPosition();
      }

      const garlandEl = document.getElementById('ha-floating-garland-bar');
      if (garlandEl) {
        let nextGarlandTop;
        if (headerBottom && headerBottom > 40) {
          nextGarlandTop = `${Math.max(minGarlandTop, Math.round(headerBottom - 2))}px`;
        } else if (menuRect && menuRect.bottom > 0) {
          nextGarlandTop = `${Math.max(minGarlandTop, Math.round(menuRect.bottom + 6))}px`;
        } else {
          nextGarlandTop = `${isIOSOrMobile ? 108 : 54}px`;
        }
        if (garlandEl.style.top !== nextGarlandTop) garlandEl.style.top = nextGarlandTop;
      }
    }

    syncHeaderMetrics(metrics = null, snapOverride = null) {
      if (metrics) this._headerMetrics = metrics;
      this._syncFloatingChrome(snapOverride);
    }

    /** Apply theme tokens, rebuild string lights and particle/Matrix layers only when keys change, and sync open modal. */
    applyTheme(snapshot = null) {
      const snap = this._resolveSnapshot(snapshot);
      if (!snap || !snap.theme) return;
      this._snapshot = snap;

      const rootOverlay = this.ensureRootOverlay();
      if (!rootOverlay) return;

      const t = snap.theme;
      const cfg = snap.config;
      const tokens = snap.tokens || {};
      for (const [tk, tv] of Object.entries(tokens)) {
        if (rootOverlay.style.getPropertyValue(tk) !== tv) {
          rootOverlay.style.setProperty(tk, tv);
        }
      }

      this._syncFloatingChrome(snap);

      const garlandEl = document.getElementById('ha-floating-garland-bar');
      if (garlandEl) {
        const gKey = `${t.id}_${cfg.garland}`;
        if (garlandEl._lastKey !== gKey) {
          garlandEl._lastKey = gKey;
          if (!cfg.garland || !t.lightsColors || t.lightsColors.length === 0) {
            garlandEl.innerHTML = '';
          } else {
            let bulbsHtml = '';
            const count = 24;
            for (let i = 0; i < count; i++) {
              const c = t.lightsColors[i % t.lightsColors.length];
              const delay = ((i % 5) * 0.4).toFixed(2);
              bulbsHtml += `<span class="garland-bulb" style="background:${c};box-shadow:0 0 8px 2px ${c};animation-delay:${delay}s;"></span>`;
            }
            garlandEl.innerHTML = bulbsHtml;
          }
        }
      }

      const partEl = document.getElementById('ha-holiday-particles-layer');
      if (partEl) {
        const pKey = `${t.id}_${cfg.particles}`;
        if (partEl._lastKey !== pKey) {
          partEl._lastKey = pKey;
          if (!cfg.particles || !t.particles || t.particles.length === 0) {
            partEl.innerHTML = '';
          } else if (t.matrixRain) {
            const glyphs = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ010101<>{}$#';
            let mHtml = '';
            const colCount = 20;
            for (let i = 0; i < colCount; i++) {
              const leftPct = Math.round((i / colCount) * 96 + ((i * 7) % 3));
              const dur = (5.5 + (i % 6) * 1.4).toFixed(1);
              const delay = ((i * 0.73) % 7.5).toFixed(2);
              const size = 11 + (i % 3) * 2;
              const len = 10 + (i % 6);
              let bodyChars = '';
              for (let j = 0; j < len; j++) {
                bodyChars += glyphs[(i * 13 + j * 7) % glyphs.length];
              }
              const headCh = glyphs[(i * 19 + len) % glyphs.length];
              mHtml += `<div class="ha-matrix-stream" style="left:${leftPct}%;font-size:${size}px;animation-duration:${dur}s;animation-delay:-${delay}s;">${bodyChars}<span class="ha-matrix-head">${headCh}</span></div>`;
            }
            partEl.innerHTML = mHtml;
          } else {
            let pHtml = '';
            const pCount = 16;
            for (let i = 0; i < pCount; i++) {
              const ch = t.particles[i % t.particles.length];
              const leftPct = Math.round((i / pCount) * 96 + (i % 3) * 1.5);
              const dur = (11 + (i % 7) * 2.2).toFixed(1);
              const delay = ((i * 0.9) % 12).toFixed(1);
              const size = 14 + (i % 4) * 3;
              pHtml += `<span class="ha-holiday-particle" style="left:${leftPct}%;font-size:${size}px;animation-duration:${dur}s;animation-delay:-${delay}s;">${ch}</span>`;
            }
            partEl.innerHTML = pHtml;
          }
        }
      }

      if (this._modalOpen) {
        this._renderModal();
      }
    }
  }

  // === Store Subscriptions, Lifecycle & Global API ===

  const overlay = new HubSettingsOverlay();
  let unsubscribeTheme = null;
  let unsubscribeRes = null;

  function bindThemeStore() {
    if (!window.HubTheme) return;
    if (!unsubscribeTheme && typeof window.HubTheme.subscribe === 'function') {
      unsubscribeTheme = window.HubTheme.subscribe((snap) => overlay.applyTheme(snap));
    }
    if (!unsubscribeRes && typeof window.HubTheme.onResources === 'function') {
      unsubscribeRes = window.HubTheme.onResources((resMap) => autoImportNewerResources(resMap), { immediate: true });
    }
  }

  const onThemeReady = (ev) => {
    bindThemeStore();
    if (ev && ev.detail) overlay.applyTheme(ev.detail);
  };
  const onThemeChange = (ev) => {
    if (ev && ev.detail) overlay.applyTheme(ev.detail);
  };
  const onResourcesUpdate = (ev) => {
    if (ev && ev.detail) autoImportNewerResources(ev.detail);
  };
  const onPrivacyChange = (ev) => {
    const enabled = ev && ev.detail ? Boolean(ev.detail.enabled) : overlay._isPrivacyEnabled();
    overlay._syncPrivacyIndicator(enabled);
    if (overlay._modalOpen) overlay._renderModal();
  };
  const onAccessChange = () => {
    if (overlay._modalOpen) overlay._renderModal();
  };
  const onResize = () => overlay._syncFloatingChrome();

  window.addEventListener('hub-theme-ready', onThemeReady);
  window.addEventListener('hub-theme-change', onThemeChange);
  window.addEventListener('hub-resources-update', onResourcesUpdate);
  window.addEventListener('hub-privacy-change', onPrivacyChange);
  window.addEventListener('hub-access-change', onAccessChange);
  window.addEventListener('resize', onResize, { passive: true });

  window.__hubSettingsUiCleanup = () => {
    if (unsubscribeTheme) { try { unsubscribeTheme(); } catch (_) {} unsubscribeTheme = null; }
    if (unsubscribeRes) { try { unsubscribeRes(); } catch (_) {} unsubscribeRes = null; }
    window.removeEventListener('hub-theme-ready', onThemeReady);
    window.removeEventListener('hub-theme-change', onThemeChange);
    window.removeEventListener('hub-resources-update', onResourcesUpdate);
    window.removeEventListener('hub-privacy-change', onPrivacyChange);
    window.removeEventListener('hub-access-change', onAccessChange);
    window.removeEventListener('resize', onResize);
  };

  window.HubSettingsUI = Object.freeze({
    VERSION: HUB_SETTINGS_UI_VER,
    openModal: () => overlay.openModal(),
    closeModal: () => overlay.closeModal(),
    applyTheme: (snap) => overlay.applyTheme(snap),
    syncHeaderMetrics: (metrics, snap) => overlay.syncHeaderMetrics(metrics, snap),
    refreshDashboard: (mode) => overlay._runDashboardRefresh(mode),
  });

  function boot() {
    overlay.ensureRootOverlay();
    bindThemeStore();
    overlay.applyTheme();
  }

  if (document.readyState === 'loading' || !document.body) {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
