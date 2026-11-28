/**
 * Home Hub — HA Chrome, Dark System UI & Dashboard Theme Applier (hub-shell.js) v6
 *
 * Load order: Core `extra_module` loaded after `ha-modal-core.js`, `hub-core.js`,
 * `ha-seasonal-themes.js` (`window.HubTheme`), and `hub-sidebar.js` (`window.HubSidebar`).
 * Feeds measured top-bar geometry (`menuRect`, `headerBottom`) to `window.HubSettingsUI`.
 *
 * Extracted from ha-seasonal-themes.js into its own focused core module (`window.HubShell`):
 *  - Subscribes to `window.HubTheme` and applies received theme settings across Home Assistant:
 *      1. Global pull-to-refresh guard (`HubCore.installPtrGuard`) & scroll-safe body background
 *      2. iOS Companion App status bar sync + HA dark root tokens (`:root`, `<home-assistant>`,
 *         `<meta name="theme-color">`, `externalBus` `theme-update`)
 *      3. Lovelace `hui-root` header/view styling & page title icon (reusing `HubSidebar`)
 *      4. Built-in HA subpage headers, cards, Material/MD3/WebAwesome inputs & alert styling
 *      5. Area Page (`HA-CONFIG-AREA-PAGE`) device source & label pill badges
 *      6. System Page (`HA-CONFIG-SYSTEM-NAVIGATION`) lowered Power / Restart bar (clear of floating pills)
 *      7. Custom dashboard shadowRoot seasonal CSS & `HUI-ERROR-CARD` auto-rebuild recovery
 *  - Measures header bar geometry (`menuRect`, `headerBottom`) for floating header controls
 *    (`HubSettingsUI` & `HubAssist`).
 */
(() => {
  const HUB_SHELL_VER = 6;
  if (window.__hubShellVer && window.__hubShellVer >= HUB_SHELL_VER) {
    return;
  }
  window.__hubShellVer = HUB_SHELL_VER;

  if (typeof window.__hubShellCleanup === 'function') {
    try { window.__hubShellCleanup(); } catch (_) {}
  }

  // === Element Tag Sets & Area Badge Metadata ===

  const DASHBOARD_TAGS = new Set([
    'UNIFIED-HOME-OVERVIEW',
    'UNIFIED-CALENDAR-HUB',
    'UNIFIED-CAMERAS-HUB',
    'UNIFIED-MEDIA-REMOTE',
    'UNIFIED-MUSIC-HUB',
    'UNIFIED-CLEANING-HUB',
    'UNIFIED-VEHICLE-HUB',
    'UNIFIED-SCHOOL-HUB',
    'UNIFIED-SHOPPING-HUB',
    'UNIFIED-MEALS-HUB',
    'UNIFIED-HOUSE-3D-MAP',
    'UNIFIED-NETWORK-HUB',
    'UNIFIED-SECURITY-HUB',
    'UNIFIED-GAMES-HUB',
  ]);

  const BUILTIN_HEADER_TAGS = new Set([
    'HASS-SUBPAGE',
    'HASS-TABS-SUBPAGE',
    'HASS-TABS-SUBPAGE-DATA-TABLE',
    'HA-TOP-APP-BAR-FIXED',
  ]);

  const BUILTIN_INPUT_TAGS = new Set([
    'HA-TEXTFIELD', 'HA-SELECT', 'HA-INPUT', 'WA-INPUT', 'WA-SELECT',
    'HA-COMBO-BOX', 'HA-ENTITY-PICKER', 'HA-SELECT-BOX', 'HA-GENERIC-PICKER',
    'MD-FILLED-TEXT-FIELD', 'MD-FILLED-SELECT', 'MWC-TEXTFIELD', 'MWC-SELECT',
  ]);

  const AREA_DOMAIN_NAMES = {
    vizio: 'Vizio',
    webostv: 'LG webOS',
    roku: 'Roku',
    cast: 'Google Cast',
    music_assistant: 'Music Assistant',
    matter: 'Matter',
    decora_wifi: 'Leviton Cloud',
    tplink: 'TP-Link',
    nest: 'Nest',
    roborock: 'Roborock',
    vesync: 'VeSync',
    brother: 'Brother',
    tesla_fleet: 'Tesla Fleet',
    tesla_wall_connector: 'Wall Connector',
    asuswrt: 'ASUS Router',
    mobile_app: 'Mobile App',
  };

  const AREA_LABEL_COLORS = {
    yellow: ['rgba(250,204,21,0.18)', 'rgba(250,204,21,0.48)', '#fef08a'],
    green: ['rgba(34,197,94,0.18)', 'rgba(74,222,128,0.48)', '#bbf7d0'],
    purple: ['rgba(168,85,247,0.20)', 'rgba(192,132,252,0.50)', '#e9d5ff'],
    'deep-purple': ['rgba(139,92,246,0.20)', 'rgba(167,139,250,0.48)', '#ddd6fe'],
    indigo: ['rgba(99,102,241,0.22)', 'rgba(129,140,248,0.50)', '#c7d2fe'],
    cyan: ['rgba(6,182,212,0.18)', 'rgba(34,211,238,0.48)', '#a5f3fc'],
    teal: ['rgba(20,184,166,0.18)', 'rgba(45,212,191,0.48)', '#99f6e4'],
    'light-blue': ['rgba(56,189,248,0.18)', 'rgba(56,189,248,0.48)', '#bae6fd'],
    blue: ['rgba(59,130,246,0.20)', 'rgba(96,165,250,0.48)', '#bfdbfe'],
    pink: ['rgba(236,72,153,0.20)', 'rgba(244,114,182,0.48)', '#fbcfe8'],
    red: ['rgba(239,68,68,0.20)', 'rgba(248,113,113,0.48)', '#fecaca'],
    amber: ['rgba(245,158,11,0.20)', 'rgba(251,191,36,0.48)', '#fde68a'],
    'deep-orange': ['rgba(249,115,22,0.20)', 'rgba(251,146,60,0.48)', '#fed7aa'],
  };

  // === Runtime State & Pull-to-Refresh Guard ===

  let currentSnapshot = null;
  let lastIosThemeSig = null;
  let iosThemeReasserted = false;
  let iosThemeLastPush = 0;
  let areaMetaCache = null;
  let areaMetaLoading = false;
  let headerMetrics = { menuRect: null, headerBottom: null };

  /** Install the global pull-to-refresh guard on document root only (never intermediate Shadow DOM ancestors). */
  function installGlobalPullToRefreshBlocker() {
    if (window.HubCore && typeof window.HubCore.installPtrGuard === 'function') {
      window.HubCore.installPtrGuard(document.body || document.documentElement);
      return;
    }
    if (!document.getElementById('ha-disable-ptr-style')) {
      const st = document.createElement('style');
      st.id = 'ha-disable-ptr-style';
      st.textContent = 'html, body { overscroll-behavior-y: none !important; overscroll-behavior: none !important; }';
      if (document.head) document.head.appendChild(st);
    }
  }

  // === Dashboard Shadow CSS & iOS Status Bar Synchronization ===

  /** Build the shadow-root layout safety and seasonal override CSS injected into custom dashboard cards. */
  function buildDashboardShadowCss(t) {
    const baseLayoutFix = `
      :host {
        width: 100% !important;
        max-width: 100% !important;
        height: auto !important;
        box-sizing: border-box !important;
      }
      .sh-container, .sh-main-grid, .sh-panel, .sh-topbar, .sh-shop-panel, .shop-topbar, .shop-card, .bus-hero-card, .weather-hero-card, .route-timeline-box, .hourly-scroll {
        max-width: 100% !important;
        min-width: 0 !important;
        box-sizing: border-box !important;
      }
      .sh-panel, .sh-topbar, .shop-topbar {
        background-color: #0e1628 !important;
        overflow: hidden !important;
      }
    `;
    if (t.id === 'default') return baseLayoutFix;
    return `
      ${baseLayoutFix}
      /* Seasonal Holiday Theme Override (${t.name}) */
      :host {
        background: ${t.bgGradient} !important;
      }
      .hub-shell, .remote-shell, .music-shell, .cleaning-shell, .shop-shell {
        background: ${t.bgGradient} !important;
        border-color: ${t.cardBorder} !important;
        box-shadow: 0 20px 50px rgba(0,0,0,0.65), 0 0 28px ${t.accentGlow} !important;
      }
      .hub-topbar, .hub-panel, .hub-card,
      .sh-topbar, .sh-panel, .hm-topbar, .hm-panel, .hm-stage-card, .hm-whatson-strip,
      .sh-shop-panel, .shop-topbar, .shop-card {
        background-color: #121016 !important;
        background-image: linear-gradient(165deg, ${t.cardBg}, rgba(10, 12, 20, 0.98)) !important;
      }
      .hub-topbar, .hub-panel, .hub-card,
      .room-bar, .status-card, .input-section, .vol-card, .apps-card,
      .hero-card, .search-card, .speaker-card, .queue-card, .playlists-card,
      .robot-card, .dock-card, .rooms-card, .consumables-card,
      .vh-topbar, .wc-card, .pw-card, .vehicle-card, .map-section,
      .sh-topbar, .sh-panel, .bus-hero-card, .weather-hero-card,
      .sh-shop-panel, .shop-topbar, .shop-card,
      .hm-topbar, .hm-panel, .hm-stage-card, .hm-whatson-strip {
        border-color: ${t.cardBorder} !important;
      }
      .hub-btn.primary, .hub-tab.active,
      .room-tab.active, .input-pill.active, .nav-mode-pill.active-roku, .nav-mode-pill.active-vizio,
      .service-tab.active, .speaker-pill.active, .filter-tab.active, .global-ping-btn, .ping-btn,
      .sync-btn, .action-btn.primary, .room-chip.selected, .hm-tab-btn.active, .hm-act-btn.primary,
      .shop-btn.primary, .shop-store-pill.active-all {
        background: ${t.accentGradient} !important;
        border-color: ${t.accentPrimary} !important;
        box-shadow: 0 4px 16px ${t.accentGlow} !important;
        color: #ffffff !important;
      }
      .dpad-circle, #dpadCircle, .dpad-ring {
        border-color: ${t.cardBorder} !important;
        box-shadow: 0 14px 34px rgba(0,0,0,0.65), 0 0 22px ${t.accentGlow} !important;
      }
      .hub-slider::-webkit-slider-thumb, .vol-slider::-webkit-slider-thumb {
        background: ${t.accentPrimary} !important;
        box-shadow: 0 0 10px ${t.accentGlow} !important;
      }
      .swipe-dot.active-roku, .swipe-dot.active-vizio {
        background: ${t.accentPrimary} !important;
      }
      .vh-logo, .sh-logo {
        background: ${t.accentGradient} !important;
        box-shadow: 0 6px 18px ${t.accentGlow} !important;
      }
    `;
  }

  /**
   * Synchronize dark HA/Material/WebAwesome tokens onto `:root` and `<home-assistant>`,
   * update `<meta name="theme-color">`, and notify the iOS/Android Companion App externalBus
   * (with a single delayed re-assertion >2.5s later to cover WKWebView cold-boot races).
   */
  function syncIosStatusBar(snap) {
    const t = snap.theme;
    const solidHeader = snap.solidHeader || '#0f172a';
    const solidBg = snap.solidBg || '#090d16';
    const solidCard = snap.solidCard || '#141b2d';
    const sig = `${t.id}|${solidHeader}|${solidBg}|${solidCard}`;

    const tokenPairs = [
      ['--app-header-background-color', solidHeader],
      ['--app-header-text-color', '#f8fafc'],
      ['--primary-background-color', solidBg],
      ['--secondary-background-color', solidCard],
      ['--card-background-color', solidCard],
      ['--ha-card-background', solidCard],
      ['--ha-card-border-color', t.cardBorder],
      ['--ha-color-surface-default', solidCard],
      ['--ha-color-surface-low', solidBg],
      ['--ha-color-surface-lower', solidBg],
      ['--ha-color-text-primary', '#f8fafc'],
      ['--ha-color-text-secondary', '#cbd5e1'],
      ['--primary-text-color', '#f8fafc'],
      ['--secondary-text-color', '#cbd5e1'],
      ['--disabled-text-color', '#94a3b8'],
      ['--text-primary-color', '#f8fafc'],
      ['--primary-color', t.accentPrimary],
      ['--accent-color', t.accentPrimary],
      ['--mdc-theme-primary', t.accentPrimary],
      ['--mdc-theme-surface', solidCard],
      ['--mdc-theme-background', solidBg],
      ['--mdc-theme-on-surface', '#f8fafc'],
      ['--mdc-theme-text-primary-on-background', '#f8fafc'],
      ['--mdc-theme-text-secondary-on-background', '#cbd5e1'],
      ['--md-sys-color-surface', solidCard],
      ['--md-sys-color-surface-container', solidCard],
      ['--md-sys-color-surface-container-low', solidBg],
      ['--md-sys-color-surface-container-high', solidHeader],
      ['--md-sys-color-on-surface', '#f8fafc'],
      ['--md-sys-color-on-surface-variant', '#cbd5e1'],
      ['--md-sys-color-secondary-container', 'rgba(56, 189, 248, 0.22)'],
      ['--md-sys-color-on-secondary-container', '#e0f2fe'],
      ['--md-sys-color-primary-container', 'rgba(56, 189, 248, 0.22)'],
      ['--md-sys-color-on-primary-container', '#e0f2fe'],
      ['--md-filled-tonal-button-container-color', 'rgba(56, 189, 248, 0.20)'],
      ['--md-filled-tonal-button-label-text-color', '#e0f2fe'],
      ['--md-filled-tonal-button-icon-color', '#bae6fd'],
      ['--md-list-container-color', solidCard],
      ['--md-list-item-label-text-color', '#f8fafc'],
      ['--md-list-item-supporting-text-color', '#cbd5e1'],
      ['--md-list-item-trailing-supporting-text-color', '#cbd5e1'],
      ['--md-list-item-leading-icon-color', '#e2e8f0'],
      ['--md-list-item-trailing-icon-color', '#cbd5e1'],
      ['--divider-color', t.cardBorder],
      ['--outline-color', t.cardBorder],
      ['--input-fill-color', 'rgba(255, 255, 255, 0.08)'],
      ['--input-ink-color', '#f8fafc'],
      ['--input-label-ink-color', '#cbd5e1'],
      ['--input-idle-line-color', 'rgba(255, 255, 255, 0.34)'],
      ['--input-hover-line-color', 'rgba(255, 255, 255, 0.65)'],
      ['--input-outlined-idle-border-color', 'rgba(255, 255, 255, 0.32)'],
      ['--input-outlined-hover-border-color', 'rgba(255, 255, 255, 0.62)'],
      ['--input-disabled-fill-color', 'rgba(255, 255, 255, 0.04)'],
      ['--input-disabled-ink-color', '#94a3b8'],
      ['--input-disabled-label-ink-color', '#94a3b8'],
      ['--input-dropdown-icon-color', '#e2e8f0'],
      ['--mdc-text-field-fill-color', 'rgba(255, 255, 255, 0.08)'],
      ['--mdc-text-field-ink-color', '#f8fafc'],
      ['--mdc-text-field-label-ink-color', '#cbd5e1'],
      ['--mdc-text-field-idle-line-color', 'rgba(255, 255, 255, 0.34)'],
      ['--mdc-text-field-hover-line-color', 'rgba(255, 255, 255, 0.65)'],
      ['--mdc-text-field-disabled-fill-color', 'rgba(255, 255, 255, 0.04)'],
      ['--mdc-text-field-disabled-ink-color', '#94a3b8'],
      ['--mdc-select-fill-color', 'rgba(255, 255, 255, 0.08)'],
      ['--mdc-select-ink-color', '#f8fafc'],
      ['--mdc-select-label-ink-color', '#cbd5e1'],
      ['--mdc-select-dropdown-icon-color', '#e2e8f0'],
      ['--mdc-select-idle-line-color', 'rgba(255, 255, 255, 0.34)'],
      ['--mdc-select-hover-line-color', 'rgba(255, 255, 255, 0.65)'],
      ['--mdc-select-disabled-fill-color', 'rgba(255, 255, 255, 0.04)'],
      ['--mdc-dialog-surface-color', solidCard],
      ['--mdc-menu-surface-color', solidCard],
      ['--mdc-theme-text-icon-on-background', '#e2e8f0'],
      ['--mdc-checkbox-unchecked-color', '#cbd5e1'],
      ['--mdc-radio-unchecked-color', '#cbd5e1'],
      ['--md-filled-text-field-container-color', 'rgba(255, 255, 255, 0.08)'],
      ['--md-filled-text-field-input-text-color', '#f8fafc'],
      ['--md-filled-text-field-label-text-color', '#cbd5e1'],
      ['--md-filled-text-field-focus-input-text-color', '#ffffff'],
      ['--md-filled-text-field-hover-input-text-color', '#ffffff'],
      ['--md-filled-select-text-field-container-color', 'rgba(255, 255, 255, 0.08)'],
      ['--md-filled-select-text-field-input-text-color', '#f8fafc'],
      ['--md-filled-select-text-field-label-text-color', '#cbd5e1'],
      ['--md-menu-container-color', solidCard],
      ['--ha-color-fill-neutral-quiet-resting', 'rgba(255, 255, 255, 0.09)'],
      ['--ha-color-fill-neutral-quiet-hover', 'rgba(255, 255, 255, 0.15)'],
      ['--ha-color-fill-neutral-quiet-active', 'rgba(255, 255, 255, 0.20)'],
      ['--ha-color-fill-neutral-normal-resting', 'rgba(255, 255, 255, 0.12)'],
      ['--ha-color-fill-neutral-normal-hover', 'rgba(255, 255, 255, 0.18)'],
      ['--ha-color-fill-primary-quiet-resting', 'rgba(56, 189, 248, 0.20)'],
      ['--ha-color-fill-primary-quiet-hover', 'rgba(56, 189, 248, 0.30)'],
      ['--ha-color-on-primary-quiet', '#e0f2fe'],
      ['--ha-color-fill-danger-quiet-resting', 'rgba(153, 27, 27, 0.42)'],
      ['--ha-color-fill-danger-quiet-hover', 'rgba(185, 28, 28, 0.52)'],
      ['--ha-color-fill-danger-quiet-active', 'rgba(185, 28, 28, 0.62)'],
      ['--ha-color-fill-danger-normal-resting', 'rgba(185, 28, 28, 0.58)'],
      ['--ha-color-fill-danger-normal-hover', 'rgba(220, 38, 38, 0.68)'],
      ['--ha-color-on-danger-quiet', '#fecaca'],
      ['--ha-color-on-danger-normal', '#ffffff'],
      ['--ha-color-border-danger-normal', 'rgba(248, 113, 113, 0.58)'],
      ['--ha-color-border-danger-quiet', 'rgba(248, 113, 113, 0.38)'],
      ['--ha-color-fill-warning-quiet-resting', 'rgba(146, 64, 14, 0.42)'],
      ['--ha-color-fill-warning-quiet-hover', 'rgba(180, 83, 9, 0.52)'],
      ['--ha-color-fill-warning-normal-resting', 'rgba(180, 83, 9, 0.58)'],
      ['--ha-color-on-warning-quiet', '#fde68a'],
      ['--ha-color-on-warning-normal', '#ffffff'],
      ['--ha-color-border-warning-normal', 'rgba(251, 191, 36, 0.55)'],
      ['--ha-color-border-warning-quiet', 'rgba(251, 191, 36, 0.35)'],
      ['--ha-color-fill-success-quiet-resting', 'rgba(6, 95, 70, 0.42)'],
      ['--ha-color-fill-success-quiet-hover', 'rgba(4, 120, 87, 0.52)'],
      ['--ha-color-on-success-quiet', '#a7f3d0'],
      ['--ha-color-border-success-quiet', 'rgba(52, 211, 153, 0.38)'],
      ['--ha-color-fill-info-quiet-resting', 'rgba(7, 89, 133, 0.42)'],
      ['--ha-color-on-info-quiet', '#bae6fd'],
      ['--ha-color-border-info-quiet', 'rgba(56, 189, 248, 0.38)'],
      ['--ha-color-on-neutral-normal', '#f8fafc'],
      ['--ha-color-on-neutral-quiet', '#e2e8f0'],
      ['--ha-color-border-neutral-normal', 'rgba(255, 255, 255, 0.26)'],
      ['--ha-color-border-neutral-quiet', 'rgba(255, 255, 255, 0.16)'],
      ['--ha-color-form-background', 'rgba(255, 255, 255, 0.08)'],
      ['--ha-color-form-background-hover', 'rgba(255, 255, 255, 0.13)'],
      ['--ha-color-form-background-disabled', 'rgba(255, 255, 255, 0.04)'],
      ['--wa-form-control-background-color', 'rgba(255, 255, 255, 0.08)'],
      ['--wa-form-control-value-color', '#f8fafc'],
      ['--wa-form-control-label-color', '#cbd5e1'],
      ['--wa-form-control-placeholder-color', '#94a3b8'],
      ['--wa-form-control-border-color', 'rgba(255, 255, 255, 0.26)'],
      ['--wa-color-surface-default', solidCard],
      ['--wa-color-surface-lowered', solidBg],
      ['--wa-color-surface-raised', solidHeader],
      ['--wa-color-text-normal', '#f8fafc'],
      ['--wa-color-text-quiet', '#cbd5e1'],
      ['--wa-color-danger-fill-quiet', 'rgba(153, 27, 27, 0.42)'],
      ['--wa-color-danger-on-quiet', '#fecaca'],
      ['--wa-color-danger-border-quiet', 'rgba(248, 113, 113, 0.42)'],
      ['--wa-color-warning-fill-quiet', 'rgba(146, 64, 14, 0.42)'],
      ['--wa-color-warning-on-quiet', '#fde68a'],
      ['--wa-color-success-fill-quiet', 'rgba(6, 95, 70, 0.42)'],
      ['--wa-color-success-on-quiet', '#a7f3d0'],
      ['--wa-color-neutral-fill-quiet', 'rgba(255, 255, 255, 0.09)'],
      ['--wa-color-neutral-on-quiet', '#f8fafc'],
      ['--ha-color-surface-default-hover', 'rgba(255, 255, 255, 0.06)'],
      ['--rgb-error-color', '248, 113, 113'],
      ['--rgb-warning-color', '251, 191, 36'],
      ['--error-color', '#f87171'],
      ['--warning-color', '#fbbf24'],
      ['--ha-color-red-95', '#3b1219'],
      ['--ha-color-red-90', '#4c1620'],
      ['--ha-color-red-80', '#7f1d1d'],
      ['--ha-color-orange-95', '#3b1e0a'],
      ['--ha-color-orange-90', '#4d270e'],
      ['--ha-color-yellow-95', '#382a0a'],
      ['--ha-color-yellow-90', '#4a370e'],
      ['--ha-color-green-95', '#0b2e22'],
      ['--ha-color-green-90', '#0f3d2d'],
      ['--ha-color-blue-95', '#0d253d'],
      ['--ha-color-blue-90', '#123252'],
      ['--ha-color-neutral-95', solidCard],
      ['--ha-color-neutral-90', solidHeader],
      ['--wa-color-red-95', '#3b1219'],
      ['--wa-color-red-90', '#4c1620'],
      ['--wa-color-orange-95', '#3b1e0a'],
      ['--wa-color-yellow-95', '#382a0a'],
      ['--wa-color-green-95', '#0b2e22'],
      ['--wa-color-blue-95', '#0d253d'],
      ['--wa-color-neutral-95', solidCard],
      ['--wa-color-neutral-90', solidHeader],
      ['--data-table-background-color', solidCard],
      ['--table-row-background-color', solidCard],
      ['--table-row-alternative-background-color', solidBg],
      ['--material-background-color', solidCard],
      ['--material-secondary-background-color', solidBg],
      ['--material-body-text-color', '#f8fafc'],
      ['--material-secondary-text-color', '#cbd5e1'],
      ['--material-divider-color', t.cardBorder],
      ['--state-icon-color', '#e2e8f0'],
    ];

    const targets = [document.documentElement, document.querySelector('home-assistant')].filter(Boolean);
    for (const el of targets) {
      if (el.style.colorScheme !== 'dark') el.style.colorScheme = 'dark';
      for (const [k, v] of tokenPairs) {
        if (el.style.getPropertyValue(k) !== v) el.style.setProperty(k, v);
      }
    }

    if (document.head) {
      let metaTheme = document.head.querySelector('meta[name="theme-color"]');
      if (!metaTheme) {
        metaTheme = document.createElement('meta');
        metaTheme.name = 'theme-color';
        document.head.appendChild(metaTheme);
      }
      if (metaTheme.content !== solidHeader) metaTheme.content = solidHeader;

      let metaIos = document.head.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
      if (!metaIos) {
        metaIos = document.createElement('meta');
        metaIos.name = 'apple-mobile-web-app-status-bar-style';
        document.head.appendChild(metaIos);
      }
      if (metaIos.content !== 'black-translucent') metaIos.content = 'black-translucent';
    }

    const now = Date.now();
    const shouldNotify = lastIosThemeSig !== sig || (!iosThemeReasserted && now - iosThemeLastPush > 2500);
    if (shouldNotify) {
      if (lastIosThemeSig === sig) iosThemeReasserted = true;
      else iosThemeReasserted = false;
      lastIosThemeSig = sig;
      iosThemeLastPush = now;
      try {
        if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.externalBus) {
          window.webkit.messageHandlers.externalBus.postMessage({ type: 'theme-update' });
        }
      } catch (_) {}
      try {
        if (window.externalApp && typeof window.externalApp.externalBus === 'function') {
          window.externalApp.externalBus(JSON.stringify({ type: 'theme-update' }));
        }
      } catch (_) {}
    }
  }

  // === Built-in HA Area & System Page Enhancements ===

  /**
   * Augment `HA-CONFIG-AREA-PAGE` device rows with integration-source and HA label pills,
   * caching registry lookups via WebSocket once per session and signature-gating DOM writes.
   */
  function enhanceAreaPageDevices(areaPageEl) {
    if (!areaPageEl || !areaPageEl.shadowRoot) return;
    const haEl = document.querySelector('home-assistant');
    const hass = (areaPageEl && areaPageEl.hass) || (haEl && haEl.hass);
    if (!hass || !hass.devices) return;

    if (!areaMetaCache && !areaMetaLoading && typeof hass.callWS === 'function') {
      areaMetaLoading = true;
      Promise.all([
        hass.callWS({ type: 'config/label_registry/list' }).catch(() => []),
        hass.callWS({ type: 'config_entries/get' }).catch(() => []),
      ]).then(([lbls, ces]) => {
        const labelsById = {};
        for (const l of (lbls || [])) {
          if (l && l.label_id) labelsById[l.label_id] = { name: l.name || l.label_id, color: l.color || '' };
        }
        const domainsByEntryId = {};
        for (const ce of (ces || [])) {
          if (ce && ce.entry_id) domainsByEntryId[ce.entry_id] = ce.domain || '';
        }
        areaMetaCache = { labelsById, domainsByEntryId };
        areaMetaLoading = false;
        enhanceAreaPageDevices(areaPageEl);
      }).catch(() => {
        areaMetaLoading = false;
      });
    }

    const sr = areaPageEl.shadowRoot;
    let stBadge = sr.getElementById('ha-seasonal-area-badges-css');
    if (!stBadge) {
      stBadge = document.createElement('style');
      stBadge.id = 'ha-seasonal-area-badges-css';
      stBadge.textContent = `
        a[href*="/config/devices/device/"] {
          display: block !important;
          text-decoration: none !important;
          border-bottom: 1px solid rgba(255, 255, 255, 0.06) !important;
        }
        a[href*="/config/devices/device/"]:last-of-type {
          border-bottom: none !important;
        }
        a[href*="/config/devices/device/"] ha-list-item,
        a[href*="/config/devices/device/"] mwc-list-item {
          --mdc-list-item-graphic-margin: 12px;
          height: auto !important;
          min-height: 36px !important;
          padding-top: 8px !important;
          padding-bottom: 2px !important;
        }
        .ha-area-dev-badges {
          display: flex !important;
          flex-wrap: wrap !important;
          gap: 5px !important;
          padding: 0 16px 10px 16px !important;
          margin-top: -6px !important;
          pointer-events: none !important;
          box-sizing: border-box !important;
        }
        ha-md-list-item .ha-area-dev-badges {
          padding: 0 !important;
          margin-top: 4px !important;
        }
        .ha-area-pill {
          display: inline-flex;
          align-items: center;
          padding: 1.5px 8px;
          border-radius: 999px;
          font-size: 10.5px;
          font-weight: 700;
          line-height: 1.35;
          letter-spacing: 0.15px;
          border: 1px solid rgba(148, 163, 184, 0.34);
          background: rgba(148, 163, 184, 0.14);
          color: #e2e8f0;
          white-space: nowrap;
        }
        .ha-area-pill.src {
          border-color: rgba(56, 189, 248, 0.38);
          background: rgba(56, 189, 248, 0.14);
          color: #bae6fd;
        }
        ha-button {
          --ha-color-fill-primary-quiet-resting: rgba(56, 189, 248, 0.18) !important;
          --ha-color-on-primary-quiet: #e0f2fe !important;
          --wa-color-brand-fill-quiet: rgba(56, 189, 248, 0.18) !important;
          --wa-color-brand-on-quiet: #e0f2fe !important;
        }
      `;
      sr.appendChild(stBadge);
    }

    const cache = areaMetaCache || { labelsById: {}, domainsByEntryId: {} };
    const items = sr.querySelectorAll('ha-md-list-item[href*="/config/devices/device/"], ha-list-item[data-device-id], a[href*="/config/devices/device/"]');
    for (const item of items) {
      const href = item.getAttribute('href') || '';
      const m = href.match(/\/config\/devices\/device\/([^/?#]+)/);
      const devId = (m && m[1]) || item.getAttribute('data-device-id');
      if (!devId) continue;
      const dev = hass.devices[devId];
      if (!dev) continue;

      const dom = cache.domainsByEntryId[dev.primary_config_entry] || '';
      let srcLabel = AREA_DOMAIN_NAMES[dom] || dev.manufacturer || '';
      if (dom === 'music_assistant' && String(dev.model || '').toLowerCase().includes('dashboard')) {
        srcLabel = 'MA Dashboard';
      }
      const devLbls = Array.isArray(dev.labels) ? dev.labels : [];
      const sig = `${srcLabel}|${devLbls.join(',')}|${Object.keys(cache.labelsById).length}`;
      if (item.getAttribute('data-ha-badges-sig') === sig) continue;
      item.setAttribute('data-ha-badges-sig', sig);

      const pills = [];
      if (srcLabel) {
        pills.push(`<span class="ha-area-pill src">${srcLabel}</span>`);
      }
      for (const lid of devLbls) {
        const lInfo = cache.labelsById[lid];
        const lName = (lInfo && lInfo.name) || lid.replace(/_/g, ' ');
        if (lName.toLowerCase() === srcLabel.toLowerCase()) continue;
        const col = lInfo && AREA_LABEL_COLORS[lInfo.color];
        const stAttr = col ? ` style="background:${col[0]};border-color:${col[1]};color:${col[2]};"` : '';
        pills.push(`<span class="ha-area-pill"${stAttr}>${lName}</span>`);
      }
      if (!pills.length) continue;

      let badgeEl = item.querySelector('.ha-area-dev-badges');
      if (!badgeEl) {
        badgeEl = document.createElement('span');
        badgeEl.className = 'ha-area-dev-badges';
        if (item.tagName === 'HA-MD-LIST-ITEM') {
          badgeEl.setAttribute('slot', 'supporting-text');
        }
        item.appendChild(badgeEl);
      }
      badgeEl.innerHTML = pills.join('');
    }
  }

  /**
   * Hide the native top-right toolbar power button on `HA-CONFIG-SYSTEM-NAVIGATION` (which
   * overlaps Home Hub's floating header pills) and proxy clicks from an in-flow Restart & Power bar.
   */
  function enhanceSystemPage(sysPageEl) {
    if (!sysPageEl || !sysPageEl.shadowRoot) return;
    const sr = sysPageEl.shadowRoot;
    const nativeBtn = sr.querySelector('[slot="toolbar-icon"]');
    const subpage = sr.querySelector('hass-subpage');
    if (!nativeBtn || !subpage) return;

    let st = sr.getElementById('hub-system-power-css');
    if (!st) {
      st = document.createElement('style');
      st.id = 'hub-system-power-css';
      st.textContent = `
        [slot="toolbar-icon"] {
          opacity: 0 !important;
          pointer-events: none !important;
          width: 0 !important;
          min-width: 0 !important;
          padding: 0 !important;
          margin: 0 !important;
          overflow: hidden !important;
        }
        .hub-sys-power-wrap {
          display: flex;
          justify-content: center;
          padding: 16px 16px 4px 16px;
          box-sizing: border-box;
          width: 100%;
        }
        .hub-sys-power-btn {
          appearance: none;
          width: 100%;
          max-width: 600px;
          display: flex;
          align-items: center;
          gap: 14px;
          padding: 12px 16px;
          border-radius: 16px;
          border: 1px solid rgba(248, 113, 113, 0.38);
          background: linear-gradient(135deg, rgba(127, 29, 29, 0.42), rgba(20, 27, 45, 0.88));
          color: #f8fafc;
          cursor: pointer;
          text-align: left;
          font-family: inherit;
          box-shadow: 0 6px 18px rgba(0, 0, 0, 0.28);
          transition: transform 0.12s ease, border-color 0.15s ease, background 0.15s ease;
          -webkit-tap-highlight-color: transparent;
          touch-action: manipulation;
        }
        .hub-sys-power-btn:hover {
          border-color: rgba(248, 113, 113, 0.68);
          background: linear-gradient(135deg, rgba(153, 27, 27, 0.56), rgba(24, 32, 54, 0.94));
        }
        .hub-sys-power-btn:active {
          transform: scale(0.985);
        }
        .hub-sys-power-ico {
          width: 40px;
          height: 40px;
          border-radius: 999px;
          background: linear-gradient(135deg, #ef4444, #b91c1c);
          color: #ffffff;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          box-shadow: 0 4px 12px rgba(239, 68, 68, 0.32);
        }
        .hub-sys-power-txt {
          display: flex;
          flex-direction: column;
          min-width: 0;
          flex: 1;
        }
        .hub-sys-power-title {
          font-size: 15px;
          font-weight: 700;
          color: #f8fafc;
          line-height: 1.25;
        }
        .hub-sys-power-sub {
          font-size: 12.5px;
          color: #cbd5e1;
          line-height: 1.3;
          margin-top: 2px;
        }
        .hub-sys-power-chev {
          color: #fca5a5;
          font-size: 20px;
          font-weight: 700;
          line-height: 1;
          flex-shrink: 0;
        }
      `;
      sr.appendChild(st);
    }

    if (sr.getElementById('hub-system-power-wrap')) return;

    const wrap = document.createElement('div');
    wrap.id = 'hub-system-power-wrap';
    wrap.className = 'hub-sys-power-wrap';
    wrap.innerHTML = `
      <button type="button" class="hub-sys-power-btn" aria-label="Restart Home Assistant or power options">
        <span class="hub-sys-power-ico" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 2v10"></path>
            <path d="M18.36 6.64a9 9 0 1 1-12.73 0"></path>
          </svg>
        </span>
        <span class="hub-sys-power-txt">
          <span class="hub-sys-power-title">Restart &amp; Power</span>
          <span class="hub-sys-power-sub">Restart Home Assistant, quick reload, or reboot system</span>
        </span>
        <span class="hub-sys-power-chev" aria-hidden="true">›</span>
      </button>
    `;
    const btn = wrap.querySelector('.hub-sys-power-btn');
    if (btn) {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const liveNative = sr.querySelector('[slot="toolbar-icon"]');
        if (!liveNative) return;
        const inner = liveNative.querySelector('ha-icon-button, button');
        if (inner && typeof inner.click === 'function') {
          inner.click();
        } else if (typeof liveNative.click === 'function') {
          liveNative.click();
        }
      });
    }

    // Insert cleanly right above the first section/card inside hass-subpage
    const firstContent = subpage.querySelector('ha-config-section, ha-card, .content, ha-navigation-list');
    if (firstContent && firstContent.parentNode === subpage) {
      subpage.insertBefore(wrap, firstContent);
    } else {
      subpage.appendChild(wrap);
    }
  }

  // === Theme Application, Shadow Traversal & Error Card Recovery ===

  function resolveSnapshot(snap) {
    if (snap && snap.theme) return snap;
    if (currentSnapshot && currentSnapshot.theme) return currentSnapshot;
    if (window.HubTheme && typeof window.HubTheme.getSnapshot === 'function') {
      return window.HubTheme.getSnapshot();
    }
    return null;
  }

  function applyTheme(snapshot = null) {
    const snap = resolveSnapshot(snapshot);
    if (!snap || !snap.theme) return;
    currentSnapshot = snap;

    const t = snap.theme;
    const solidHeader = snap.solidHeader || '#0f172a';
    const solidCard = snap.solidCard || '#141b2d';
    const solidBg = snap.solidBg || '#090d16';
    let menuRect = null;
    let headerBottom = null;

    syncIosStatusBar(snap);

    if (window.HubModal && typeof window.HubModal.onRouteCheck === 'function') {
      window.HubModal.onRouteCheck();
    }
    if (window.HubAccess && typeof window.HubAccess.enforceRoute === 'function') {
      window.HubAccess.enforceRoute();
    }

    // Respect active HubModal scroll locks so background theme ticks never strip modal overflow locks
    const modalLocked = Boolean(window.HubModal && window.HubModal.isLocked && window.HubModal.isLocked());
    if (document.documentElement) {
      if (!modalLocked) {
        document.documentElement.style.removeProperty('overflow-x');
        document.documentElement.style.removeProperty('overflow-y');
      }
      document.documentElement.style.background = t.bgGradient;
    }
    if (document.body) {
      if (!modalLocked) {
        document.body.style.removeProperty('overflow-x');
        document.body.style.removeProperty('overflow-y');
      }
      document.body.style.background = t.bgGradient;
    }

    const pageTitleIconCss = (window.HubSidebar && window.HubSidebar.PAGE_TITLE_ICON_CSS) || '';
    const injectPageTitleIcon = (window.HubSidebar && typeof window.HubSidebar.injectPageTitleIcon === 'function')
      ? window.HubSidebar.injectPageTitleIcon
      : null;

    // 1. Style Home Assistant's Top App Header (hui-root) & Built-in System Subpages
    try {
      const ha = document.querySelector('home-assistant');
      const main = ha && ha.shadowRoot && ha.shadowRoot.querySelector('home-assistant-main');
      const panelLovelace = main && main.shadowRoot && main.shadowRoot.querySelector('ha-panel-lovelace');
      const huiRoot = panelLovelace && panelLovelace.shadowRoot && panelLovelace.shadowRoot.querySelector('hui-root');

      if (huiRoot && huiRoot.shadowRoot) {
        const sr = huiRoot.shadowRoot;
        let hrStyle = sr.getElementById('ha-seasonal-header-css');
        if (!hrStyle) {
          hrStyle = document.createElement('style');
          hrStyle.id = 'ha-seasonal-header-css';
          sr.appendChild(hrStyle);
        }
        if (!modalLocked) {
          for (const elClr of [panelLovelace, huiRoot, sr.getElementById('layout'), sr.getElementById('view'), sr.querySelector('hui-view'), sr.querySelector('hui-panel-view')]) {
            if (elClr && elClr.style) {
              elClr.style.removeProperty('overscroll-behavior');
              elClr.style.removeProperty('overscroll-behavior-y');
            }
          }
        }
        const hrCss = `
          :host, #layout, #view, hui-view, hui-panel-view {
            background: ${t.bgGradient} !important;
          }
          hui-view, hui-panel-view {
            height: auto !important;
            min-height: 100% !important;
          }
          .header, app-header, app-toolbar, .toolbar, ha-top-app-bar-fixed {
            background: ${t.headerBg} !important;
            color: #f8fafc !important;
            border-bottom: 1px solid ${t.cardBorder} !important;
            --mdc-theme-primary: ${solidHeader} !important;
            --app-header-background-color: ${solidHeader} !important;
            --app-header-text-color: #f8fafc !important;
          }
          ha-menu-button, ha-icon-button, [main-title], .title {
            color: #f8fafc !important;
          }
          ${pageTitleIconCss}
          .action-items {
            opacity: 0 !important;
            pointer-events: none !important;
          }
        `;
        if (hrStyle.textContent !== hrCss) {
          hrStyle.textContent = hrCss;
        }

        const lovelaceTitleEl = sr.querySelector('[main-title], .main-title, .toolbar .title, .header .title');
        if (lovelaceTitleEl && injectPageTitleIcon) {
          injectPageTitleIcon(lovelaceTitleEl);
        }

        const menuEl = sr.querySelector('ha-menu-button, [main-title], .title');
        if (menuEl) {
          menuRect = menuEl.getBoundingClientRect();
        }
        const headerEl = sr.querySelector('.toolbar, app-toolbar, .header, ha-top-app-bar-fixed');
        if (headerEl) {
          const hRect = headerEl.getBoundingClientRect();
          if (hRect && hRect.bottom > 0) {
            headerBottom = hRect.bottom;
          }
        }
      }

      const panelResolver = main && main.shadowRoot && main.shadowRoot.querySelector('partial-panel-resolver');
      if (panelResolver) {
        const builtinHeaderCss = `
          :host {
            --app-header-background-color: ${solidHeader} !important;
            --app-header-text-color: #f8fafc !important;
            --primary-background-color: ${solidBg} !important;
            --secondary-background-color: ${solidCard} !important;
            --card-background-color: ${solidCard} !important;
            --ha-card-background: ${solidCard} !important;
            --primary-text-color: #f8fafc !important;
            --secondary-text-color: #cbd5e1 !important;
            --mdc-theme-primary: ${solidHeader} !important;
            --mdc-theme-on-primary: #f8fafc !important;
            --mdc-theme-surface: ${solidCard} !important;
            --md-sys-color-surface: ${solidCard} !important;
            --md-list-container-color: ${solidCard} !important;
          }
          .header, .toolbar, header, .mdc-top-app-bar, app-header, app-toolbar, #toolbar {
            background: ${t.headerBg} !important;
            background-color: ${solidHeader} !important;
            color: #f8fafc !important;
            border-bottom: 1px solid ${t.cardBorder} !important;
          }
          .main-title, [main-title], .title, .toolbar-label, ha-menu-button, ha-icon-button, ha-icon-button-arrow-prev {
            color: #f8fafc !important;
          }
          .main-title, [main-title] {
            padding-right: 172px !important;
            overflow: hidden !important;
            text-overflow: ellipsis !important;
            white-space: nowrap !important;
            box-sizing: border-box !important;
          }
          ${pageTitleIconCss}
          .content, #content, .container {
            background: transparent !important;
            color: #f8fafc !important;
          }
        `;
        const builtinCardCss = `
          :host {
            --card-background-color: ${solidCard} !important;
            --ha-card-background: ${solidCard} !important;
            --primary-background-color: ${solidBg} !important;
            --secondary-background-color: ${solidCard} !important;
            --primary-text-color: #f8fafc !important;
            --secondary-text-color: #cbd5e1 !important;
            --md-list-container-color: ${solidCard} !important;
            --md-list-item-label-text-color: #f8fafc !important;
            --md-list-item-supporting-text-color: #cbd5e1 !important;
            --md-sys-color-surface: ${solidCard} !important;
            --md-sys-color-on-surface: #f8fafc !important;
            --md-sys-color-on-surface-variant: #cbd5e1 !important;
            --divider-color: ${t.cardBorder} !important;
            --input-fill-color: rgba(255, 255, 255, 0.08) !important;
            --input-ink-color: #f8fafc !important;
            --input-label-ink-color: #cbd5e1 !important;
            --mdc-text-field-fill-color: rgba(255, 255, 255, 0.08) !important;
            --mdc-text-field-ink-color: #f8fafc !important;
            --mdc-text-field-label-ink-color: #cbd5e1 !important;
            --mdc-select-fill-color: rgba(255, 255, 255, 0.08) !important;
            --mdc-select-ink-color: #f8fafc !important;
            --mdc-select-label-ink-color: #cbd5e1 !important;
            --mdc-select-dropdown-icon-color: #e2e8f0 !important;
            --ha-color-form-background: rgba(255, 255, 255, 0.08) !important;
            --wa-form-control-background-color: rgba(255, 255, 255, 0.08) !important;
            --wa-form-control-value-color: #f8fafc !important;
            --wa-form-control-label-color: #cbd5e1 !important;
            --ha-color-fill-primary-quiet-resting: rgba(56, 189, 248, 0.20) !important;
            --ha-color-on-primary-quiet: #e0f2fe !important;
            --ha-color-fill-danger-quiet-resting: rgba(153, 27, 27, 0.42) !important;
            --ha-color-fill-danger-quiet-hover: rgba(185, 28, 28, 0.52) !important;
            --ha-color-on-danger-quiet: #fecaca !important;
            --ha-color-border-danger-quiet: rgba(248, 113, 113, 0.42) !important;
            --ha-color-fill-warning-quiet-resting: rgba(146, 64, 14, 0.42) !important;
            --ha-color-on-warning-quiet: #fde68a !important;
            --ha-color-border-warning-quiet: rgba(251, 191, 36, 0.38) !important;
            --ha-color-fill-success-quiet-resting: rgba(6, 95, 70, 0.42) !important;
            --ha-color-on-success-quiet: #a7f3d0 !important;
            --wa-color-danger-fill-quiet: rgba(153, 27, 27, 0.42) !important;
            --wa-color-danger-on-quiet: #fecaca !important;
            --wa-color-warning-fill-quiet: rgba(146, 64, 14, 0.42) !important;
            --wa-color-warning-on-quiet: #fde68a !important;
            --ha-color-red-95: #3b1219 !important;
            --ha-color-red-90: #4c1620 !important;
            --ha-color-orange-95: #3b1e0a !important;
            --ha-color-yellow-95: #382a0a !important;
            --ha-color-green-95: #0b2e22 !important;
            --ha-color-blue-95: #0d253d !important;
            --ha-color-neutral-95: ${solidCard} !important;
            --ha-color-neutral-90: ${solidHeader} !important;
            --wa-color-red-95: #3b1219 !important;
            --wa-color-orange-95: #3b1e0a !important;
            --wa-color-yellow-95: #382a0a !important;
            --wa-color-neutral-95: ${solidCard} !important;
          }
          ha-card, ha-md-list {
            background: ${solidCard} !important;
            background-color: ${solidCard} !important;
            border-color: ${t.cardBorder} !important;
            color: #f8fafc !important;
          }
          ha-card.state-error, ha-card.state-failed-unload, ha-card.state-not-loaded,
          ha-card.attention, .attention ha-card, .state-error, .state-failed-unload,
          .state-not-loaded, .error-card, .issue, .alert.error {
            background: rgba(127, 29, 29, 0.36) !important;
            background-color: rgba(127, 29, 29, 0.36) !important;
            border-color: rgba(248, 113, 113, 0.48) !important;
            color: #f8fafc !important;
          }
          .attention ha-md-list, .state-error ha-md-list, .state-not-loaded ha-md-list,
          .state-failed-unload ha-md-list {
            background: rgba(127, 29, 29, 0.24) !important;
            background-color: rgba(127, 29, 29, 0.24) !important;
            color: #f8fafc !important;
          }
          .state-error .secondary, .attention .secondary, .error-message, .message {
            color: #fecaca !important;
          }
        `;
        const builtinInputCss = `
          .mdc-text-field--filled:not(.mdc-text-field--disabled),
          .mdc-select--filled .mdc-select__anchor,
          .input, .combobox, [part="base"] {
            background-color: rgba(255, 255, 255, 0.09) !important;
            color: #f8fafc !important;
          }
          .mdc-text-field__input, .mdc-select__selected-text, input, select, textarea, [part="input"] {
            color: #f8fafc !important;
            -webkit-text-fill-color: #f8fafc !important;
          }
          .mdc-floating-label, .mdc-text-field__affix, [part="label"], [part="suffix"], [part="prefix"] {
            color: #cbd5e1 !important;
          }
          .mdc-select__dropdown-icon, .mdc-select__dropdown-icon-graphic {
            fill: #e2e8f0 !important;
            color: #e2e8f0 !important;
          }
        `;

        // Traverse built-in HA settings/panel shadow roots (depth-capped at 12) to theme headers, cards, and inputs
        const walkBuiltinPages = (node, depth = 0) => {
          if (!node || depth > 12) return;
          const children = node.children ? Array.from(node.children) : [];
          for (const ch of children) {
            if (!ch || ch.tagName === 'HA-PANEL-LOVELACE') continue;
            if (ch.shadowRoot) {
              if (BUILTIN_INPUT_TAGS.has(ch.tagName)) {
                let sti = ch.shadowRoot.getElementById('ha-seasonal-builtin-input');
                if (!sti) {
                  sti = document.createElement('style');
                  sti.id = 'ha-seasonal-builtin-input';
                  ch.shadowRoot.appendChild(sti);
                }
                if (sti.textContent !== builtinInputCss) sti.textContent = builtinInputCss;
              }
              if (BUILTIN_HEADER_TAGS.has(ch.tagName)) {
                let st = ch.shadowRoot.getElementById('ha-seasonal-builtin-hdr');
                if (!st) {
                  st = document.createElement('style');
                  st.id = 'ha-seasonal-builtin-hdr';
                  ch.shadowRoot.appendChild(st);
                }
                if (st.textContent !== builtinHeaderCss) st.textContent = builtinHeaderCss;
                const bTitle = ch.shadowRoot.querySelector('.main-title, [main-title], .toolbar-label');
                if (bTitle && injectPageTitleIcon) {
                  injectPageTitleIcon(bTitle);
                }
                if (!menuRect) {
                  const mBtn = ch.shadowRoot.querySelector('ha-menu-button, ha-icon-button-arrow-prev, .main-title, [main-title]');
                  if (mBtn) {
                    const mr = mBtn.getBoundingClientRect();
                    if (mr && mr.height > 0) menuRect = mr;
                  }
                }
                if (!headerBottom) {
                  const hdr = ch.shadowRoot.querySelector('.toolbar, .header, header, .mdc-top-app-bar');
                  if (hdr) {
                    const hr = hdr.getBoundingClientRect();
                    if (hr && hr.bottom > 0) headerBottom = hr.bottom;
                  }
                }
              } else if (
                ch.tagName.startsWith('HA-CONFIG')
                || ch.tagName.startsWith('HA-PANEL-')
                || ch.tagName === 'HA-NAVIGATION-LIST'
                || ch.tagName === 'HA-INTEGRATION-CARD'
                || ch.tagName === 'HA-ALERT'
                || ch.tagName === 'HA-EXPANSION-PANEL'
              ) {
                let stc = ch.shadowRoot.getElementById('ha-seasonal-builtin-card');
                if (!stc) {
                  stc = document.createElement('style');
                  stc.id = 'ha-seasonal-builtin-card';
                  ch.shadowRoot.appendChild(stc);
                }
                if (stc.textContent !== builtinCardCss) stc.textContent = builtinCardCss;
                if (ch.tagName === 'HA-CONFIG-AREA-PAGE') {
                  enhanceAreaPageDevices(ch);
                } else if (ch.tagName === 'HA-CONFIG-SYSTEM-NAVIGATION') {
                  enhanceSystemPage(ch);
                }
              }
              walkBuiltinPages(ch.shadowRoot, depth + 1);
            }
            walkBuiltinPages(ch, depth + 1);
          }
        };
        walkBuiltinPages(panelResolver, 0);
      }
    } catch (_) {
      // ignore transient render frames
    }

    headerMetrics = { menuRect, headerBottom };
    if (window.HubSettingsUI && typeof window.HubSettingsUI.syncHeaderMetrics === 'function') {
      window.HubSettingsUI.syncHeaderMetrics(headerMetrics, snap);
    }

    // 2. Recursively inject seasonal CSS into custom dashboard shadowRoots & recover error cards
    const shadowCss = buildDashboardShadowCss(t);
    const walkShadow = (rootNode) => {
      if (!rootNode) return;
      const children = rootNode.querySelectorAll ? rootNode.querySelectorAll('*') : [];
      for (const el of children) {
        // Auto-recover transient HUI-ERROR-CARDs when a route opens before its custom card chunk finishes registering
        if (el.tagName === 'HUI-ERROR-CARD') {
          const p = window.location.pathname || '/';
          if (customElements.get('unified-house-3d-map') && p.startsWith('/map')) {
            el.dispatchEvent(new CustomEvent('ll-rebuild', { bubbles: true, composed: true }));
          } else if (customElements.get('unified-home-overview') && (p.startsWith('/lovelace') || p.startsWith('/home') || p === '/')) {
            el.dispatchEvent(new CustomEvent('ll-rebuild', { bubbles: true, composed: true }));
          } else if (customElements.get('unified-calendar-hub') && p.startsWith('/dashboard-calendar')) {
            el.dispatchEvent(new CustomEvent('ll-rebuild', { bubbles: true, composed: true }));
          } else if (customElements.get('unified-cameras-hub') && p.startsWith('/dashboard-cameras')) {
            el.dispatchEvent(new CustomEvent('ll-rebuild', { bubbles: true, composed: true }));
          } else if (customElements.get('unified-shopping-hub') && p.startsWith('/dashboard-shopping')) {
            el.dispatchEvent(new CustomEvent('ll-rebuild', { bubbles: true, composed: true }));
          } else if (customElements.get('unified-meals-hub') && p.startsWith('/dashboard-meals')) {
            el.dispatchEvent(new CustomEvent('ll-rebuild', { bubbles: true, composed: true }));
          } else if (customElements.get('unified-network-hub') && p.startsWith('/dashboard-network')) {
            el.dispatchEvent(new CustomEvent('ll-rebuild', { bubbles: true, composed: true }));
          } else if (customElements.get('unified-security-hub') && p.startsWith('/dashboard-security')) {
            el.dispatchEvent(new CustomEvent('ll-rebuild', { bubbles: true, composed: true }));
          }
        }
        if (DASHBOARD_TAGS.has(el.tagName) && el.shadowRoot) {
          let st = el.shadowRoot.getElementById('ha-seasonal-shadow-css');
          if (!st) {
            st = document.createElement('style');
            st.id = 'ha-seasonal-shadow-css';
            el.shadowRoot.appendChild(st);
          }
          if (st.textContent !== shadowCss) {
            st.textContent = shadowCss;
          }
        } else if (el.shadowRoot) {
          walkShadow(el.shadowRoot);
        }
      }
    };
    walkShadow(document);
  }

  // === Store Subscription, Lifecycle & Global API ===

  let unsubscribeTheme = null;
  const timers = [];

  function bindThemeStore() {
    if (unsubscribeTheme) return;
    if (window.HubTheme && typeof window.HubTheme.subscribe === 'function') {
      unsubscribeTheme = window.HubTheme.subscribe((snap) => applyTheme(snap));
    }
  }

  const onThemeReady = (ev) => {
    bindThemeStore();
    if (ev && ev.detail) applyTheme(ev.detail);
  };
  const onThemeChange = (ev) => {
    if (ev && ev.detail) applyTheme(ev.detail);
  };
  const onLocationOrResize = () => applyTheme();

  window.addEventListener('hub-theme-ready', onThemeReady);
  window.addEventListener('hub-theme-change', onThemeChange);
  window.addEventListener('location-changed', onLocationOrResize);
  window.addEventListener('resize', onLocationOrResize, { passive: true });

  timers.push(setInterval(() => applyTheme(), 750));

  window.__hubShellCleanup = () => {
    if (unsubscribeTheme) {
      try { unsubscribeTheme(); } catch (_) {}
      unsubscribeTheme = null;
    }
    timers.forEach((id) => clearInterval(id));
    timers.length = 0;
    window.removeEventListener('hub-theme-ready', onThemeReady);
    window.removeEventListener('hub-theme-change', onThemeChange);
    window.removeEventListener('location-changed', onLocationOrResize);
    window.removeEventListener('resize', onLocationOrResize);
  };

  window.HubShell = Object.freeze({
    VERSION: HUB_SHELL_VER,
    DASHBOARD_TAGS,
    getHeaderMetrics: () => ({ ...headerMetrics }),
    applyTheme,
    refresh: () => applyTheme(),
  });

  function boot() {
    installGlobalPullToRefreshBlocker();
    bindThemeStore();
    applyTheme();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
