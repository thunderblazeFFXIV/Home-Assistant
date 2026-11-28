/**
 * Unified User & Access Admin Hub (v8)
 * Custom Lovelace Panel Card: custom:unified-admin-hub
 *
 * Admin-only Home Assistant control console backed by `action=admin_hub` and
 * HA WebSocket services (`home_hub.admin_create_user`, `home_hub.admin_delete_user`,
 * `home_hub.admin_save_user_access`, `home_hub.admin_reset_user_access`,
 * `home_hub.admin_apply_all`).
 *
 * Lets HA administrators create/remove Home Assistant users (with login
 * credentials and optional linked Person entities) and configure per-user
 * dashboard visibility, default landing dashboard, optional birthday (auto-triggers
 * Birthday Party & Confetti theme), Kid Mode presets, Shopping Kids Requests mode,
 * Gemini Chat & Voice Assist, Game Server & Security admin controls, simplified
 * flat sidebar, HA built-in system panels, and privacy mode.
 *
 * Views: User Editor (roster + policy editor) and Access Matrix (household grid).
 * Core modules: HubCardBase, HubUI, HubModal, HubAccess, HubCore.
 */
(() => {
  const ADMIN_HUB_VER = 8;

  // === Dashboard Group Metadata, Feature Toggles & Scoped Styles ===

  const GROUP_META = [
    { id: 'home_family', label: 'Home & Family', icon: '🏠' },
    { id: 'controllers', label: 'Controllers & Media', icon: '🎛️' },
    { id: 'system', label: 'System & Admin', icon: '⚙️' },
  ];

  // Per-user capability switches; `invert` flips visual ON/OFF vs stored boolean,
  // and `adminLock` keeps HA Admins from locking themselves out of system panels.
  const FEATURE_TOGGLES = [
    {
      key: 'shopping_kid_mode',
      icon: '🛒',
      title: 'Shopping: Kids Requests Mode',
      desc: 'Show the playful Kids Requests interface for parent approval instead of the full household grocery & Walmart manager.',
      invert: false,
      adminLock: false,
    },
    {
      key: 'allow_assist',
      icon: '✨',
      title: 'Google Gemini Chat & Voice',
      desc: 'Show the floating Gemini Chat & Voice assistant buttons and allow voice/text smart-home commands.',
      invert: false,
      adminLock: false,
    },
    {
      key: 'games_admin_controls',
      icon: '🎮',
      title: 'Game Servers: Admin Controls',
      desc: 'Allow Add Game, Edit, Config & VM Power Shutdown on Game Servers (when off, user can only Start/Stop/Restart/Logs).',
      invert: false,
      adminLock: false,
    },
    {
      key: 'security_admin_controls',
      icon: '🛡️',
      title: 'Security: Code Quality & Config',
      desc: 'Allow SonarQube Code Quality, Unit Test runner & Scanner Config tabs when Security dashboard is enabled.',
      invert: false,
      adminLock: false,
    },
    {
      key: 'allow_sidebar_groups',
      icon: '📋',
      title: 'Simplified Flat Sidebar',
      desc: 'Hide collapsible sidebar group headers (Home & Family, Controllers, System) for a cleaner, simpler navigation list.',
      invert: true,
      adminLock: false,
    },
    {
      key: 'allow_ha_system_panels',
      icon: '⚙️',
      title: 'HA Built-in System Panels',
      desc: 'Allow access to Home Assistant Energy, History, Activity, Media, To-Do, Settings & Developer Tools.',
      invert: false,
      adminLock: true,
    },
    {
      key: 'allow_privacy_mode',
      icon: '🙈',
      title: 'Privacy / Screenshot Mode',
      desc: 'Show the Hide IPs, Names & Areas screenshot redaction toggle in the Settings Cog.',
      invert: false,
      adminLock: false,
    },
  ];

  const EXTRA_CSS = `
    .adm-wrap {
      padding: 12px 14px 40px;
      width: 100%;
      max-width: 1380px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
      min-width: 0;
    }
    .adm-title-block {
      display: flex;
      align-items: center;
      gap: 11px;
      min-width: 0;
    }
    .adm-emblem {
      width: 42px;
      height: 42px;
      border-radius: 13px;
      background: linear-gradient(135deg, rgba(245, 158, 11, 0.30), rgba(56, 189, 248, 0.24));
      border: 1px solid rgba(251, 191, 36, 0.48);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 21px;
      flex-shrink: 0;
    }
    .adm-title {
      font-size: 18px;
      font-weight: 800;
      letter-spacing: -0.01em;
      line-height: 1.2;
      color: var(--hub-text, #f8fafc);
    }
    .adm-sub {
      font-size: 12px;
      color: var(--hub-muted, #94a3b8);
      font-weight: 600;
      margin-top: 2px;
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .adm-split {
      display: grid;
      grid-template-columns: 300px minmax(0, 1fr);
      gap: 12px;
      align-items: start;
      min-width: 0;
    }
    :host([data-layout="mobile"]) .adm-split,
    :host([data-layout="tablet"]) .adm-split {
      grid-template-columns: minmax(0, 1fr);
    }
    .adm-roster {
      display: flex;
      flex-direction: column;
      gap: 8px;
      min-width: 0;
    }
    .adm-roster-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .adm-user-btn {
      appearance: none;
      width: 100%;
      text-align: left;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 10px 11px;
      border-radius: 14px;
      border: 1px solid rgba(148, 163, 184, 0.18);
      background: rgba(15, 23, 42, 0.62);
      color: #f8fafc;
      cursor: pointer;
      transition: background 0.14s ease, border-color 0.14s ease, transform 0.1s ease;
    }
    .adm-user-btn:hover {
      background: rgba(30, 41, 59, 0.85);
      border-color: rgba(148, 163, 184, 0.36);
    }
    .adm-user-btn.active {
      background: linear-gradient(135deg, rgba(14, 165, 233, 0.20), rgba(99, 102, 241, 0.18));
      border-color: var(--ht-accent, #38bdf8);
      box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.25), 0 8px 20px rgba(2, 6, 23, 0.36);
    }
    .adm-avatar {
      width: 38px;
      height: 38px;
      border-radius: 50%;
      background: linear-gradient(135deg, #0ea5e9, #6366f1);
      border: 1.5px solid rgba(255, 255, 255, 0.28);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 14px;
      font-weight: 800;
      color: #ffffff;
      flex-shrink: 0;
      overflow: hidden;
    }
    .adm-avatar.kid { background: linear-gradient(135deg, #f59e0b, #ec4899); }
    .adm-avatar.admin { background: linear-gradient(135deg, #10b981, #0ea5e9); }
    .adm-avatar img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .adm-user-meta {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .adm-user-name {
      font-size: 13.5px;
      font-weight: 800;
      color: #f8fafc;
      display: flex;
      align-items: center;
      gap: 6px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .adm-user-sub {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
      font-size: 11px;
      color: #94a3b8;
      font-weight: 700;
    }
    .adm-dirty-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #fbbf24;
      box-shadow: 0 0 8px rgba(251, 191, 36, 0.8);
      flex-shrink: 0;
    }
    .adm-editor {
      display: flex;
      flex-direction: column;
      gap: 12px;
      min-width: 0;
    }
    .adm-section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 10px;
    }
    .adm-section-title {
      font-size: 14px;
      font-weight: 800;
      color: #f8fafc;
      display: flex;
      align-items: center;
      gap: 7px;
    }
    .adm-section-sub {
      font-size: 12px;
      color: #94a3b8;
      font-weight: 600;
      margin-top: 2px;
    }
    .adm-preset-row {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 8px;
      margin-top: 10px;
    }
    .adm-preset-btn {
      appearance: none;
      text-align: left;
      padding: 10px 12px;
      border-radius: 13px;
      border: 1px solid rgba(148, 163, 184, 0.22);
      background: rgba(15, 23, 42, 0.65);
      color: #e2e8f0;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 3px;
      transition: border-color 0.14s ease, background 0.14s ease;
    }
    .adm-preset-btn:hover {
      border-color: rgba(148, 163, 184, 0.44);
      background: rgba(30, 41, 59, 0.85);
    }
    .adm-preset-btn.active {
      border: 1.5px solid var(--ht-accent, #38bdf8);
      background: linear-gradient(135deg, rgba(56, 189, 248, 0.18), rgba(99, 102, 241, 0.16));
      background: color-mix(in srgb, var(--ht-accent, #38bdf8) 18%, rgba(15, 23, 42, 0.86));
      box-shadow: 0 0 0 1px var(--ht-accent, #38bdf8), 0 6px 20px var(--ht-accent-glow, rgba(56, 189, 248, 0.28));
    }
    .adm-preset-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .adm-preset-name {
      font-size: 13px;
      font-weight: 800;
      color: #f8fafc;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .adm-preset-desc {
      font-size: 11px;
      color: #94a3b8;
      line-height: 1.35;
      font-weight: 600;
    }
    .adm-group-lbl {
      font-size: 11px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: #94a3b8;
      margin: 10px 0 6px;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .adm-group-lbl:first-of-type { margin-top: 2px; }
    .adm-dash-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(225px, 1fr));
      gap: 8px;
    }
    .adm-toggle-card {
      appearance: none;
      text-align: left;
      width: 100%;
      padding: 10px 12px;
      border-radius: 13px;
      border: 1px solid rgba(148, 163, 184, 0.20);
      background: rgba(15, 23, 42, 0.62);
      color: #f8fafc;
      cursor: pointer;
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      transition: background 0.14s ease, border-color 0.14s ease, opacity 0.14s ease;
    }
    .adm-toggle-card:hover:not(:disabled) {
      background: rgba(30, 41, 59, 0.84);
      border-color: rgba(148, 163, 184, 0.38);
    }
    .adm-toggle-card.on {
      background: rgba(16, 185, 129, 0.11);
      border-color: rgba(52, 211, 153, 0.44);
    }
    .adm-toggle-card.kid-hero.on {
      background: linear-gradient(135deg, rgba(245, 158, 11, 0.18), rgba(236, 72, 153, 0.14));
      border-color: rgba(251, 191, 36, 0.58);
    }
    .adm-toggle-card:disabled {
      opacity: 0.58;
      cursor: not-allowed;
    }
    .adm-tc-left {
      display: flex;
      align-items: flex-start;
      gap: 9px;
      min-width: 0;
      flex: 1;
    }
    .adm-tc-ic {
      width: 30px;
      height: 30px;
      border-radius: 9px;
      background: rgba(255, 255, 255, 0.07);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 16px;
      flex-shrink: 0;
      margin-top: 1px;
    }
    .adm-tc-name {
      font-size: 13px;
      font-weight: 800;
      color: #f8fafc;
      line-height: 1.25;
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .adm-tc-desc {
      font-size: 11px;
      color: #94a3b8;
      line-height: 1.35;
      margin-top: 2px;
      font-weight: 600;
    }
    .adm-switch {
      width: 40px;
      height: 22px;
      border-radius: 999px;
      background: rgba(100, 116, 139, 0.45);
      border: 1px solid rgba(148, 163, 184, 0.35);
      position: relative;
      flex-shrink: 0;
      margin-top: 3px;
      transition: background 0.16s ease, border-color 0.16s ease;
    }
    .adm-switch::after {
      content: '';
      position: absolute;
      top: 2px;
      left: 2px;
      width: 16px;
      height: 16px;
      border-radius: 50%;
      background: #e2e8f0;
      transition: transform 0.16s ease, background 0.16s ease;
    }
    .adm-toggle-card.on .adm-switch {
      background: rgba(16, 185, 129, 0.85);
      border-color: #34d399;
    }
    .adm-toggle-card.kid-hero.on .adm-switch {
      background: linear-gradient(135deg, #f59e0b, #ec4899);
      border-color: #fde68a;
    }
    .adm-toggle-card.on .adm-switch::after {
      transform: translateX(18px);
      background: #ffffff;
    }
    .adm-feature-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));
      gap: 8px;
      margin-top: 10px;
    }
    .adm-landing-row {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 10px;
      margin-top: 12px;
      padding-top: 12px;
      border-top: 1px solid rgba(148, 163, 184, 0.16);
    }
    .adm-bday-row {
      display: grid;
      grid-template-columns: 1.25fr 0.85fr;
      gap: 6px;
    }
    .adm-preview-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
      padding: 10px 12px;
      border-radius: 13px;
      background: rgba(2, 6, 23, 0.45);
      border: 1px solid rgba(148, 163, 184, 0.16);
    }
    .adm-save-bar {
      position: sticky;
      bottom: 10px;
      z-index: 5;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 12px 15px;
      border-radius: 16px;
      background: rgba(15, 23, 42, 0.94);
      border: 1.5px solid var(--ht-accent, rgba(56, 189, 248, 0.45));
      box-shadow: 0 12px 32px rgba(2, 6, 23, 0.65);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
    }
    .adm-matrix-wrap {
      width: 100%;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
    }
    .adm-matrix {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
      min-width: 780px;
    }
    .adm-matrix th,
    .adm-matrix td {
      padding: 8px 7px;
      text-align: center;
      border-bottom: 1px solid rgba(148, 163, 184, 0.14);
      white-space: nowrap;
    }
    .adm-matrix th:first-child,
    .adm-matrix td:first-child {
      text-align: left;
      position: sticky;
      left: 0;
      background: rgba(15, 23, 42, 0.95);
      z-index: 2;
      padding-left: 10px;
    }
    .adm-matrix th {
      font-size: 11px;
      font-weight: 800;
      color: #94a3b8;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    .adm-matrix tr.clickable:hover td {
      background: rgba(56, 189, 248, 0.09);
      cursor: pointer;
    }
    .adm-cell-on {
      color: #34d399;
      font-weight: 900;
      font-size: 14px;
    }
    .adm-cell-off {
      color: #475569;
      font-weight: 700;
    }
    .adm-locked-card {
      padding: 36px 20px;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10px;
    }
  `;

  // === Pure Policy & Display Helpers ===

  const BIRTHDAY_MONTHS = [
    { v: '01', short: 'Jan', label: 'January', days: 31 },
    { v: '02', short: 'Feb', label: 'February', days: 29 },
    { v: '03', short: 'Mar', label: 'March', days: 31 },
    { v: '04', short: 'Apr', label: 'April', days: 30 },
    { v: '05', short: 'May', label: 'May', days: 31 },
    { v: '06', short: 'Jun', label: 'June', days: 30 },
    { v: '07', short: 'Jul', label: 'July', days: 31 },
    { v: '08', short: 'Aug', label: 'August', days: 31 },
    { v: '09', short: 'Sep', label: 'September', days: 30 },
    { v: '10', short: 'Oct', label: 'October', days: 31 },
    { v: '11', short: 'Nov', label: 'November', days: 30 },
    { v: '12', short: 'Dec', label: 'December', days: 31 },
  ];

  function maxDaysForMonth(monthStr) {
    const hit = BIRTHDAY_MONTHS.find((m) => m.v === monthStr);
    return hit ? hit.days : 31;
  }

  function parseBirthdayParts(raw) {
    const m = String(raw || '').trim().match(/^(?:\d{4}[-/])?(\d{1,2})[-/](\d{1,2})$/);
    if (!m) return { month: '', day: '' };
    const mo = Number.parseInt(m[1], 10);
    const dy = Number.parseInt(m[2], 10);
    if (mo < 1 || mo > 12) return { month: '', day: '' };
    const month = String(mo).padStart(2, '0');
    const maxD = maxDaysForMonth(month);
    if (dy < 1 || dy > maxD) return { month: '', day: '' };
    return { month, day: String(dy).padStart(2, '0') };
  }

  function formatBirthdayLabel(raw) {
    const { month, day } = parseBirthdayParts(raw);
    if (!month || !day) return '';
    const hit = BIRTHDAY_MONTHS.find((m) => m.v === month);
    return hit ? `${hit.short} ${Number.parseInt(day, 10)}` : '';
  }

  function buildBirthdayMonthOptions(selectedMonth) {
    return `<option value="" ${!selectedMonth ? 'selected' : ''}>Not set</option>` +
      BIRTHDAY_MONTHS.map(
        (m) => `<option value="${m.v}" ${selectedMonth === m.v ? 'selected' : ''}>${m.label}</option>`
      ).join('');
  }

  function buildBirthdayDayOptions(selectedMonth, selectedDay) {
    if (!selectedMonth) {
      return '<option value="" selected>Day</option>';
    }
    const maxD = maxDaysForMonth(selectedMonth);
    const curDay = Math.min(Math.max(1, Number.parseInt(selectedDay, 10) || 1), maxD);
    const opts = [];
    for (let d = 1; d <= maxD; d += 1) {
      const val = String(d).padStart(2, '0');
      opts.push(`<option value="${val}" ${curDay === d ? 'selected' : ''}>${d}</option>`);
    }
    return opts.join('');
  }

  // Deep-clone and normalize a policy object with safe defaults so draft edits
  // never mutate the cached server policy.
  function clonePolicy(pol) {
    return {
      restricted: Boolean(pol && pol.restricted),
      kid_mode: Boolean(pol && pol.kid_mode),
      allowed_dashboards: Array.isArray(pol && pol.allowed_dashboards) ? pol.allowed_dashboards.slice() : [],
      default_panel: String((pol && pol.default_panel) || 'lovelace'),
      allow_assist: pol ? pol.allow_assist !== false : true,
      allow_privacy_mode: pol ? pol.allow_privacy_mode !== false : true,
      allow_sidebar_groups: pol ? pol.allow_sidebar_groups !== false : true,
      allow_ha_system_panels: pol ? pol.allow_ha_system_panels !== false : true,
      shopping_kid_mode: Boolean(pol && pol.shopping_kid_mode),
      games_admin_controls: pol ? pol.games_admin_controls !== false : true,
      security_admin_controls: pol ? pol.security_admin_controls !== false : true,
      notes: String((pol && pol.notes) || ''),
      birthday: String((pol && pol.birthday) || ''),
      preset: String((pol && pol.preset) || 'custom'),
    };
  }

  function initialsFor(name) {
    const parts = String(name || 'U').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return 'U';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }

  class UnifiedAdminHub extends (window.HubCardBase || HTMLElement) {
    // === Lifecycle & State Accessors ===

    constructor() {
      super();
      this._adminHubVersion = ADMIN_HUB_VER;
      this.attachShadow({ mode: 'open' });
      this._hass = null;
      this._data = null;
      this._loading = false;
      this._saving = false;
      this._applyingAll = false;
      this._error = '';
      this._activeTab = 'editor';
      this._search = '';
      this._selectedUid = '';
      this._draft = null;
      this._dirty = false;
      this._bound = false;
    }

    setConfig(config) {
      this._config = config || {};
    }

    getCardSize() {
      return 8;
    }

    set hass(h) {
      const prevUid = this._hass && this._hass.user ? this._hass.user.id : '';
      const nextUid = h && h.user ? h.user.id : '';
      this._hass = h;
      if (!this._data && !this._loading && this._isAdmin()) {
        void this._fetchStatus();
      } else if (prevUid !== nextUid) {
        this._render();
      }
    }

    connectedCallback() {
      this._installPullToRefreshBlocker({ ignoreSelector: '.adm-matrix-wrap' });
      this._bindResponsiveLayout(() => this._render());
      this._render();
      if (this._isAdmin()) {
        void this._fetchStatus();
      }
    }

    disconnectedCallback() {
      this._unbindResponsiveLayout();
      this._closePortals(['admin-reset-confirm', 'admin-create-user', 'admin-delete-confirm']);
    }

    _isAdmin() {
      const u = this._hass && this._hass.user;
      if (u) return Boolean(u.is_admin || u.is_owner);
      if (window.HubAccess && typeof window.HubAccess.getCurrentUser === 'function') {
        const cu = window.HubAccess.getCurrentUser();
        return Boolean(cu && (cu.isAdmin || cu.isOwner));
      }
      return false;
    }

    _getUsers() {
      return (this._data && Array.isArray(this._data.users)) ? this._data.users : [];
    }

    _getDashboards() {
      return (this._data && Array.isArray(this._data.dashboards)) ? this._data.dashboards : [];
    }

    _getPresets() {
      return (this._data && Array.isArray(this._data.presets)) ? this._data.presets : [];
    }

    _getSelectedUser() {
      const users = this._getUsers();
      if (!users.length) return null;
      const hit = users.find((u) => u.user_id === this._selectedUid);
      return hit || users[0];
    }

    _selectUser(uid) {
      const users = this._getUsers();
      const target = users.find((u) => u.user_id === uid) || users[0];
      if (!target) return;
      this._selectedUid = target.user_id;
      this._draft = clonePolicy(target.policy);
      this._dirty = false;
      this._render();
    }

    // Compare normalized saved vs draft policies (ignoring dashboard order and
    // server-derived `preset`/`restricted` flags) to avoid false dirty states.
    _recomputeDirty() {
      const user = this._getSelectedUser();
      if (!user || !this._draft) {
        this._dirty = false;
        return;
      }
      const orig = clonePolicy(user.policy);
      const cur = clonePolicy(this._draft);
      orig.allowed_dashboards.sort();
      cur.allowed_dashboards.sort();
      orig.preset = '';
      cur.preset = '';
      orig.restricted = false;
      cur.restricted = false;
      this._dirty = JSON.stringify(orig) !== JSON.stringify(cur);
    }

    // === Backend Polling & Status Hydration ===

    // Fetch users, dashboard catalog, and presets; on first load, default to
    // the first non-admin account since admins typically edit family/kid profiles.
    async _fetchStatus(keepSelection = true) {
      if (this._loading) return;
      this._loading = true;
      this._error = '';
      this._render();
      try {
        const res = await this._apiGet('admin_hub', { cmd: 'status' });
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Failed to load user access data');
        }
        this._data = res;
        const users = this._getUsers();
        if (users.length) {
          const existing = keepSelection && users.find((u) => u.user_id === this._selectedUid);
          const pick = existing || users.find((u) => !u.is_admin) || users[0];
          this._selectedUid = pick.user_id;
          this._draft = clonePolicy(pick.policy);
          this._dirty = false;
        }
      } catch (err) {
        this._error = (err && err.message) ? err.message : 'Unable to reach admin_hub API';
      } finally {
        this._loading = false;
        this._render();
      }
    }

    // === Draft Policy Mutations (Presets, Dashboards, Kid Mode & Features) ===

    // Apply a preset to the unsaved draft while preserving admin notes and
    // enforcing admin guardrails (admins keep dashboard-admin and system panels).
    _applyPresetToDraft(presetId) {
      const user = this._getSelectedUser();
      if (!user || !this._draft) return;
      const preset = this._getPresets().find((p) => p.id === presetId);
      if (!preset || !preset.policy) return;
      if (user.is_admin && presetId === 'kid') {
        this._toast('HA Admin accounts cannot be placed in Kid Mode lockout.', 'warn');
        return;
      }
      const next = clonePolicy(preset.policy);
      next.notes = this._draft.notes || '';
      next.birthday = this._draft.birthday || '';
      if (user.is_admin) {
        if (!next.allowed_dashboards.includes('dashboard-admin')) {
          next.allowed_dashboards.push('dashboard-admin');
        }
        next.allow_ha_system_panels = true;
        next.kid_mode = false;
      } else {
        next.allowed_dashboards = next.allowed_dashboards.filter((d) => d !== 'dashboard-admin');
      }
      if (!next.allowed_dashboards.includes(next.default_panel)) {
        next.default_panel = next.allowed_dashboards[0] || 'dashboard-calendar';
      }
      this._draft = next;
      this._recomputeDirty();
      this._render();
      this._toast(`Applied ${preset.label} preset (unsaved) — tap Save & Apply`, 'info', 2600);
    }

    // Toggle a dashboard in the draft while preserving catalog order, preventing
    // an empty dashboard list, and updating default_panel if the default was removed.
    _toggleDashboardInDraft(dashId) {
      const user = this._getSelectedUser();
      if (!user || !this._draft) return;
      const dash = this._getDashboards().find((d) => d.id === dashId);
      if (!dash) return;
      if (dash.admin_only) return;

      const cur = new Set(this._draft.allowed_dashboards || []);
      if (cur.has(dashId)) {
        if (cur.size <= 1) {
          this._toast('Each user must have at least one enabled dashboard.', 'warn');
          return;
        }
        cur.delete(dashId);
      } else {
        cur.add(dashId);
      }
      const ordered = this._getDashboards()
        .map((d) => d.id)
        .filter((id) => cur.has(id));
      this._draft.allowed_dashboards = ordered;
      if (!cur.has(this._draft.default_panel)) {
        this._draft.default_panel = ordered[0] || 'dashboard-calendar';
      }
      this._recomputeDirty();
      this._render();
    }

    _bulkDashboardsInDraft(mode) {
      const user = this._getSelectedUser();
      if (!user || !this._draft) return;
      const all = this._getDashboards();
      let nextIds = [];
      if (mode === 'all') {
        nextIds = all.filter((d) => !d.admin_only || user.is_admin).map((d) => d.id);
      } else if (mode === 'kid') {
        nextIds = all.filter((d) => d.kid_default || (user.is_admin && d.admin_only)).map((d) => d.id);
      } else {
        nextIds = ['dashboard-calendar'];
        if (user.is_admin) nextIds.push('dashboard-admin');
      }
      this._draft.allowed_dashboards = nextIds;
      if (!nextIds.includes(this._draft.default_panel)) {
        this._draft.default_panel = nextIds[0] || 'dashboard-calendar';
      }
      this._recomputeDirty();
      this._render();
    }

    // Toggle Kid Mode and apply bundled kid-safe defaults; individual feature
    // switches below remain customizable afterward.
    _toggleKidModeInDraft() {
      const user = this._getSelectedUser();
      if (!user || !this._draft) return;
      if (user.is_admin) {
        this._toast('HA Admin accounts cannot be switched into Kid Mode.', 'warn');
        return;
      }
      const nextKid = !this._draft.kid_mode;
      this._draft.kid_mode = nextKid;
      if (nextKid) {
        this._draft.shopping_kid_mode = true;
        this._draft.allow_assist = false;
        this._draft.allow_sidebar_groups = false;
        this._draft.allow_ha_system_panels = false;
        this._draft.allow_privacy_mode = false;
        this._draft.games_admin_controls = false;
        this._draft.security_admin_controls = false;
        this._toast('🧒 Kid Mode enabled — kid-safe defaults applied (customizable below)', 'info', 3000);
      } else {
        this._draft.shopping_kid_mode = false;
        this._draft.allow_assist = true;
        this._draft.allow_sidebar_groups = true;
        this._draft.games_admin_controls = true;
      }
      this._recomputeDirty();
      this._render();
    }

    _toggleFeatureInDraft(key, invert = false) {
      const user = this._getSelectedUser();
      if (!user || !this._draft) return;
      if (key === 'allow_ha_system_panels' && user.is_admin) {
        this._toast('HA Admin accounts always keep HA system panels.', 'warn');
        return;
      }
      const currentVal = Boolean(this._draft[key]);
      this._draft[key] = !currentVal;
      if (invert) {
        // Already toggled the underlying boolean cleanly
      }
      this._recomputeDirty();
      this._render();
    }

    // === Persistence, Reset & User Lifecycle Modals ===

    _syncThemeBirthdays() {
      if (window.HubTheme && typeof window.HubTheme.syncFromServer === 'function') {
        void window.HubTheme.syncFromServer();
      }
    }

    // Persist the draft policy via WS service (with REST fallback) and trigger a
    // live hub-access-refresh if the admin edited their own account.
    async _saveSelectedUser() {
      const user = this._getSelectedUser();
      if (!user || !this._draft || this._saving) return;
      this._saving = true;
      this._render();
      try {
        const callerUid = (this._hass && this._hass.user && this._hass.user.id) || '';
        const payload = {
          user_id: user.user_id,
          caller_user_id: callerUid,
          policy: clonePolicy(this._draft),
        };
        const res = await this._apiServiceOrPost(
          'admin_save_user_access',
          'admin_hub',
          'save_user',
          payload
        );
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Failed to save user policy');
        }
        this._toast(`✅ Saved & applied access settings for ${user.name}`, 'success', 3400);
        await this._fetchStatus(true);
        this._syncThemeBirthdays();
        if (callerUid && callerUid === user.user_id) {
          window.dispatchEvent(new Event('hub-access-refresh'));
        }
      } catch (err) {
        this._toast(`❌ ${(err && err.message) || 'Save failed'}`, 'error', 4200);
      } finally {
        this._saving = false;
        this._render();
      }
    }

    _openResetConfirmModal() {
      const user = this._getSelectedUser();
      if (!user || !window.HubModal || typeof window.HubModal.getPortal !== 'function') {
        void this._resetSelectedUser();
        return;
      }
      const portal = window.HubModal.getPortal('admin-reset-confirm', {
        title: `↩️ Reset ${user.name}'s Access`,
        maxWidth: '440px',
      });
      const defLabel = user.default_role === 'admin'
        ? 'Admin (Full Access)'
        : (user.default_role === 'kid' ? 'Default Kid Mode' : 'Full Adult Access');
      portal.bodyEl.innerHTML = `
        <div class="hub-desc-box">
          Remove the custom access override for <strong>${this._esc(user.name)}</strong> and revert to <strong>${this._esc(defLabel)}</strong>?
        </div>
        <div class="hub-form-actions" style="margin-top:12px;">
          <button type="button" class="hub-btn ghost" id="admResetCancel">Cancel</button>
          <button type="button" class="hub-btn warn" id="admResetConfirm">↩️ Reset to Default</button>
        </div>
      `;
      const cancelBtn = portal.bodyEl.querySelector('#admResetCancel');
      const okBtn = portal.bodyEl.querySelector('#admResetConfirm');
      if (cancelBtn) {
        cancelBtn.addEventListener('click', () => window.HubModal.closePortal('admin-reset-confirm', true));
      }
      if (okBtn) {
        okBtn.addEventListener('click', () => {
          window.HubModal.closePortal('admin-reset-confirm', true);
          void this._resetSelectedUser();
        });
      }
      portal.open();
    }

    async _resetSelectedUser() {
      const user = this._getSelectedUser();
      if (!user || this._saving) return;
      this._saving = true;
      this._render();
      try {
        const callerUid = (this._hass && this._hass.user && this._hass.user.id) || '';
        const res = await this._apiServiceOrPost(
          'admin_reset_user_access',
          'admin_hub',
          'reset_user',
          { user_id: user.user_id, caller_user_id: callerUid }
        );
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Failed to reset user policy');
        }
        this._toast(`↩️ Reset ${user.name} back to default policy`, 'success', 3200);
        await this._fetchStatus(true);
        this._syncThemeBirthdays();
      } catch (err) {
        this._toast(`❌ ${(err && err.message) || 'Reset failed'}`, 'error', 4200);
      } finally {
        this._saving = false;
        this._render();
      }
    }

    async _applyAllToHa() {
      if (this._applyingAll) return;
      this._applyingAll = true;
      this._render();
      try {
        const callerUid = (this._hass && this._hass.user && this._hass.user.id) || '';
        const res = await this._apiServiceOrPost(
          'admin_apply_all',
          'admin_hub',
          'apply_all',
          { caller_user_id: callerUid }
        );
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Failed to re-apply access policies');
        }
        const sum = res.summary || {};
        const dCnt = Array.isArray(sum.dashboards_updated) ? sum.dashboards_updated.length : 0;
        const uCnt = Array.isArray(sum.user_data_updated) ? sum.user_data_updated.length : 0;
        this._toast(`✅ Synced all policies (${dCnt} dashboard(s), ${uCnt} user profile(s) updated)`, 'success', 3500);
        await this._fetchStatus(true);
      } catch (err) {
        this._toast(`❌ ${(err && err.message) || 'Apply failed'}`, 'error', 4200);
      } finally {
        this._applyingAll = false;
        this._render();
      }
    }

    // Open the Add User modal portal with auto-slugging username generation,
    // client-side credential checks, and admin-aware preset pills.
    _openCreateUserModal() {
      if (!window.HubModal || typeof window.HubModal.getPortal !== 'function') {
        this._toast('Modal service unavailable.', 'error');
        return;
      }
      const portal = window.HubModal.getPortal('admin-create-user', {
        title: '➕ Add Home Assistant User',
        maxWidth: '540px',
      });
      const presets = this._getPresets();
      let selectedPreset = 'adult';
      let userEditedUsername = false;
      let busy = false;

      const suggestSlug = (rawName) => {
        const clean = String(rawName || '')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, '_');
        let start = 0;
        let end = clean.length;
        const isEdge = (ch) => ch === '.' || ch === '_' || ch === '-';
        while (start < end && isEdge(clean[start])) start += 1;
        while (end > start && isEdge(clean[end - 1])) end -= 1;
        return clean.slice(start, end).slice(0, 64);
      };

      const renderPresetPills = (isAdmin) => {
        const host = portal.bodyEl.querySelector('#admCuPresets');
        if (!host) return;
        if (isAdmin && selectedPreset === 'kid') selectedPreset = 'adult';
        host.innerHTML = presets.map((p) => {
          const disabled = Boolean(isAdmin && p.id === 'kid');
          const active = selectedPreset === p.id;
          return `
            <button type="button"
              class="hub-btn sm ${active ? 'primary' : 'ghost'}"
              data-cu-preset="${this._esc(p.id)}"
              ${disabled ? 'disabled' : ''}>
              ${p.icon} ${this._esc(p.label)}
            </button>
          `;
        }).join('');
      };

      portal.bodyEl.innerHTML = `
        <form id="admCuForm" style="display:flex;flex-direction:column;gap:12px;">
          <div class="hub-form-grid">
            <div class="hub-field">
              <label for="admCuName">Display Name *</label>
              <input id="admCuName" class="hub-input" type="text" maxlength="80" required autocomplete="off" placeholder="e.g. Alex" />
            </div>
            <div class="hub-field">
              <label for="admCuUsername">Username *</label>
              <input id="admCuUsername" class="hub-input" type="text" maxlength="64" autocomplete="off" placeholder="e.g. alex" />
            </div>
          </div>

          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;color:#cbd5e1;cursor:pointer;">
            <input id="admCuCreateLogin" type="checkbox" checked style="width:16px;height:16px;accent-color:#38bdf8;" />
            <span>Create Home Assistant login credentials (username &amp; password)</span>
          </label>

          <div id="admCuCredFields" class="hub-form-grid">
            <div class="hub-field">
              <label for="admCuPass">Password * (min 6 chars)</label>
              <input id="admCuPass" class="hub-input" type="password" minlength="6" maxlength="128" autocomplete="new-password" placeholder="••••••••" />
            </div>
            <div class="hub-field">
              <label for="admCuPass2">Confirm Password *</label>
              <input id="admCuPass2" class="hub-input" type="password" minlength="6" maxlength="128" autocomplete="new-password" placeholder="••••••••" />
            </div>
          </div>

          <div class="hub-ctrl-group">
            <div class="hub-ctrl-label">
              <span>Initial Access Profile</span>
              <span style="font-size:11px;font-weight:600;color:#94a3b8;text-transform:none;">Customizable right after creation</span>
            </div>
            <div id="admCuPresets" class="hub-btn-row"></div>
          </div>

          <div class="hub-ctrl-group" style="gap:8px;">
            <div class="hub-ctrl-label"><span>Home Assistant Account Options</span></div>
            <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;color:#e2e8f0;cursor:pointer;">
              <input id="admCuIsAdmin" type="checkbox" style="width:16px;height:16px;accent-color:#38bdf8;" />
              <span>🛡️ Administrator (can access HA Settings &amp; User Admin)</span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;color:#e2e8f0;cursor:pointer;">
              <input id="admCuLocalOnly" type="checkbox" style="width:16px;height:16px;accent-color:#38bdf8;" />
              <span>🏠 Local network only (block remote login outside home LAN)</span>
            </label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;color:#e2e8f0;cursor:pointer;">
              <input id="admCuCreatePerson" type="checkbox" checked style="width:16px;height:16px;accent-color:#38bdf8;" />
              <span>👤 Also create linked Person entity (for presence &amp; 3D Map)</span>
            </label>
          </div>

          <div class="hub-field">
            <label for="admCuBdayMonth">🎂 Birthday (Optional · Triggers Confetti Theme)</label>
            <div style="display:grid;grid-template-columns:1.25fr 0.85fr;gap:8px;">
              <select id="admCuBdayMonth" class="hub-select">${buildBirthdayMonthOptions('')}</select>
              <select id="admCuBdayDay" class="hub-select" disabled>${buildBirthdayDayOptions('', '')}</select>
            </div>
          </div>

          <div class="hub-field">
            <label for="admCuNotes">Admin Note (Optional)</label>
            <input id="admCuNotes" class="hub-input" type="text" maxlength="160" placeholder="e.g. Guest tablet account" />
          </div>

          <div id="admCuErr" class="hub-form-err"></div>

          <div class="hub-form-actions">
            <button type="button" class="hub-btn ghost" id="admCuCancel">Cancel</button>
            <button type="submit" class="hub-btn primary" id="admCuSubmit">➕ Create User</button>
          </div>
        </form>
      `;

      renderPresetPills(false);

      const form = portal.bodyEl.querySelector('#admCuForm');
      const nameInp = portal.bodyEl.querySelector('#admCuName');
      const userInp = portal.bodyEl.querySelector('#admCuUsername');
      const loginChk = portal.bodyEl.querySelector('#admCuCreateLogin');
      const credBox = portal.bodyEl.querySelector('#admCuCredFields');
      const passInp = portal.bodyEl.querySelector('#admCuPass');
      const pass2Inp = portal.bodyEl.querySelector('#admCuPass2');
      const adminChk = portal.bodyEl.querySelector('#admCuIsAdmin');
      const localChk = portal.bodyEl.querySelector('#admCuLocalOnly');
      const personChk = portal.bodyEl.querySelector('#admCuCreatePerson');
      const bdayMonthSel = portal.bodyEl.querySelector('#admCuBdayMonth');
      const bdayDaySel = portal.bodyEl.querySelector('#admCuBdayDay');
      const notesInp = portal.bodyEl.querySelector('#admCuNotes');
      const errEl = portal.bodyEl.querySelector('#admCuErr');
      const cancelBtn = portal.bodyEl.querySelector('#admCuCancel');
      const submitBtn = portal.bodyEl.querySelector('#admCuSubmit');

      if (bdayMonthSel && bdayDaySel) {
        bdayMonthSel.addEventListener('change', () => {
          const mo = String(bdayMonthSel.value || '');
          const curDay = String(bdayDaySel.value || '01');
          bdayDaySel.innerHTML = buildBirthdayDayOptions(mo, curDay);
          bdayDaySel.disabled = !mo;
        });
      }

      if (nameInp && userInp) {
        nameInp.addEventListener('input', () => {
          if (!userEditedUsername) {
            userInp.value = suggestSlug(nameInp.value);
          }
        });
        userInp.addEventListener('input', () => {
          userEditedUsername = userInp.value.trim().length > 0;
        });
      }

      if (loginChk && credBox && userInp) {
        loginChk.addEventListener('change', () => {
          const on = Boolean(loginChk.checked);
          credBox.style.display = on ? '' : 'none';
          userInp.disabled = !on;
        });
      }

      if (adminChk) {
        adminChk.addEventListener('change', () => {
          renderPresetPills(Boolean(adminChk.checked));
        });
      }

      portal.bodyEl.addEventListener('click', (ev) => {
        const pBtn = ev.target && ev.target.closest ? ev.target.closest('[data-cu-preset]') : null;
        if (pBtn && !pBtn.disabled) {
          selectedPreset = pBtn.getAttribute('data-cu-preset') || 'adult';
          renderPresetPills(Boolean(adminChk && adminChk.checked));
        }
      });

      if (cancelBtn) {
        cancelBtn.addEventListener('click', () => window.HubModal.closePortal('admin-create-user', true));
      }

      if (form) {
        form.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          if (busy) return;
          if (errEl) errEl.textContent = '';

          const name = String(nameInp ? nameInp.value : '').trim();
          const createLogin = Boolean(loginChk && loginChk.checked);
          const username = String(userInp ? userInp.value : '').trim().toLowerCase();
          const password = String(passInp ? passInp.value : '');
          const password2 = String(pass2Inp ? pass2Inp.value : '');

          if (!name) {
            if (errEl) errEl.textContent = 'Display name is required.';
            return;
          }
          if (createLogin) {
            if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(username)) {
              if (errEl) errEl.textContent = 'Username must be 2–64 lowercase letters, numbers, ".", "_", or "-".';
              return;
            }
            if (password.length < 6) {
              if (errEl) errEl.textContent = 'Password must be at least 6 characters.';
              return;
            }
            if (password !== password2) {
              if (errEl) errEl.textContent = 'Passwords do not match.';
              return;
            }
          }

          busy = true;
          if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = '⏳ Creating…';
          }
          try {
            const callerUid = (this._hass && this._hass.user && this._hass.user.id) || '';
            const bdayMo = String(bdayMonthSel ? bdayMonthSel.value : '');
            const bdayDy = String(bdayDaySel ? bdayDaySel.value : '');
            const payload = {
              name,
              username: createLogin ? username : '',
              password: createLogin ? password : '',
              create_login: createLogin,
              is_admin: Boolean(adminChk && adminChk.checked),
              local_only: Boolean(localChk && localChk.checked),
              create_person: Boolean(personChk && personChk.checked),
              preset: selectedPreset,
              birthday: bdayMo && bdayDy ? `${bdayMo}-${bdayDy}` : '',
              notes: String(notesInp ? notesInp.value : '').trim(),
              caller_user_id: callerUid,
            };
            const res = await this._apiServiceOrPost(
              'admin_create_user',
              'admin_hub',
              'create_user',
              payload
            );
            if (!res || res.ok === false) {
              throw new Error((res && res.error) || 'Failed to create user');
            }
            window.HubModal.closePortal('admin-create-user', true);
            const createdUid = res.user && res.user.user_id ? res.user.user_id : '';
            if (createdUid) this._selectedUid = createdUid;
            const loginNote = createLogin ? ` (login: ${res.username || username})` : '';
            this._toast(`✅ Created user ${name}${loginNote}`, 'success', 3800);
            await this._fetchStatus(true);
            this._syncThemeBirthdays();
          } catch (err) {
            if (errEl) errEl.textContent = (err && err.message) || 'Failed to create user.';
          } finally {
            busy = false;
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = '➕ Create User';
            }
          }
        });
      }

      portal.open();
      if (nameInp) setTimeout(() => nameInp.focus(), 60);
    }

    // Guard against deleting the HA Owner or the currently signed-in admin,
    // and optionally delete the user's linked person entity alongside the account.
    _openDeleteUserConfirmModal() {
      const user = this._getSelectedUser();
      const callerUid = (this._hass && this._hass.user && this._hass.user.id) || '';
      if (!user || user.is_owner || (callerUid && user.user_id === callerUid)) return;
      if (!window.HubModal || typeof window.HubModal.getPortal !== 'function') {
        void this._deleteSelectedUser(false);
        return;
      }
      const portal = window.HubModal.getPortal('admin-delete-confirm', {
        title: `🗑️ Delete User: ${user.name}`,
        maxWidth: '450px',
      });
      portal.bodyEl.innerHTML = `
        <div class="hub-desc-box" style="border-color:rgba(248,113,113,0.42);background:rgba(239,68,68,0.10);">
          Permanently delete Home Assistant user <strong>${this._esc(user.name)}</strong> and revoke their login credentials? This cannot be undone.
        </div>
        ${user.person_entity_id ? `
          <label style="display:flex;align-items:center;gap:8px;margin-top:12px;font-size:12.5px;font-weight:700;color:#e2e8f0;cursor:pointer;">
            <input id="admDelPersonChk" type="checkbox" style="width:16px;height:16px;accent-color:#f87171;" />
            <span>Also delete linked Person entity (<code>${this._esc(user.person_entity_id)}</code>)</span>
          </label>
        ` : ''}
        <div class="hub-form-actions" style="margin-top:14px;">
          <button type="button" class="hub-btn ghost" id="admDelCancel">Cancel</button>
          <button type="button" class="hub-btn danger" id="admDelConfirm">🗑️ Delete Permanently</button>
        </div>
      `;
      const cancelBtn = portal.bodyEl.querySelector('#admDelCancel');
      const okBtn = portal.bodyEl.querySelector('#admDelConfirm');
      const delPersonChk = portal.bodyEl.querySelector('#admDelPersonChk');
      if (cancelBtn) {
        cancelBtn.addEventListener('click', () => window.HubModal.closePortal('admin-delete-confirm', true));
      }
      if (okBtn) {
        okBtn.addEventListener('click', () => {
          const delPerson = Boolean(delPersonChk && delPersonChk.checked);
          window.HubModal.closePortal('admin-delete-confirm', true);
          void this._deleteSelectedUser(delPerson);
        });
      }
      portal.open();
    }

    async _deleteSelectedUser(deletePerson = false) {
      const user = this._getSelectedUser();
      if (!user || this._saving) return;
      this._saving = true;
      this._render();
      try {
        const callerUid = (this._hass && this._hass.user && this._hass.user.id) || '';
        const res = await this._apiServiceOrPost(
          'admin_delete_user',
          'admin_hub',
          'delete_user',
          {
            user_id: user.user_id,
            delete_person: Boolean(deletePerson),
            caller_user_id: callerUid,
          }
        );
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Failed to delete user');
        }
        this._selectedUid = '';
        this._toast(`🗑️ Deleted user ${user.name}`, 'success', 3400);
        await this._fetchStatus(false);
        this._syncThemeBirthdays();
      } catch (err) {
        this._toast(`❌ ${(err && err.message) || 'Delete failed'}`, 'error', 4200);
      } finally {
        this._saving = false;
        this._render();
      }
    }

    // === Delegated Event Handlers & Incremental Sync ===

    // Attach Shadow DOM delegated listeners once so full re-renders don't stack
    // handlers; search and notes inputs update incrementally to keep focus.
    _bindEvents() {
      if (this._bound) return;
      this._bound = true;
      this.shadowRoot.addEventListener('click', (e) => {
        const target = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
        if (!target) return;
        const act = target.getAttribute('data-act');
        if (act === 'tab') {
          this._activeTab = target.getAttribute('data-tab') || 'editor';
          this._render();
        } else if (act === 'refresh') {
          void this._fetchStatus(true);
        } else if (act === 'apply-all') {
          void this._applyAllToHa();
        } else if (act === 'select-user') {
          const uid = target.getAttribute('data-uid') || '';
          this._activeTab = 'editor';
          this._selectUser(uid);
        } else if (act === 'preset') {
          this._applyPresetToDraft(target.getAttribute('data-preset') || 'adult');
        } else if (act === 'toggle-dash') {
          this._toggleDashboardInDraft(target.getAttribute('data-did') || '');
        } else if (act === 'bulk-dash') {
          this._bulkDashboardsInDraft(target.getAttribute('data-mode') || 'all');
        } else if (act === 'toggle-kid-mode') {
          this._toggleKidModeInDraft();
        } else if (act === 'toggle-feat') {
          const fKey = target.getAttribute('data-fkey') || '';
          const inv = target.getAttribute('data-invert') === '1';
          this._toggleFeatureInDraft(fKey, inv);
        } else if (act === 'save-user') {
          void this._saveSelectedUser();
        } else if (act === 'discard') {
          const u = this._getSelectedUser();
          if (u) {
            this._draft = clonePolicy(u.policy);
            this._dirty = false;
            this._render();
          }
        } else if (act === 'reset-user') {
          this._openResetConfirmModal();
        } else if (act === 'add-user') {
          this._openCreateUserModal();
        } else if (act === 'delete-user') {
          this._openDeleteUserConfirmModal();
        }
      });

      this.shadowRoot.addEventListener('input', (e) => {
        const el = e.target;
        if (!el) return;
        if (el.id === 'admSearchInput') {
          this._search = String(el.value || '');
          this._renderRosterOnly();
        } else if (el.id === 'admNotesInput' && this._draft) {
          this._draft.notes = String(el.value || '').slice(0, 160);
          this._recomputeDirty();
          this._syncSaveBarState();
        }
      });

      this.shadowRoot.addEventListener('change', (e) => {
        const el = e.target;
        if (!el) return;
        if (el.id === 'admDefaultPanelSelect' && this._draft) {
          this._draft.default_panel = String(el.value || 'lovelace');
          this._recomputeDirty();
          this._render();
        } else if (el.id === 'admBirthdayMonth' && this._draft) {
          const mo = String(el.value || '');
          if (!mo) {
            this._draft.birthday = '';
          } else {
            const cur = parseBirthdayParts(this._draft.birthday);
            const maxD = maxDaysForMonth(mo);
            const dy = String(Math.min(Math.max(1, Number.parseInt(cur.day, 10) || 1), maxD)).padStart(2, '0');
            this._draft.birthday = `${mo}-${dy}`;
          }
          this._recomputeDirty();
          this._render();
        } else if (el.id === 'admBirthdayDay' && this._draft) {
          const cur = parseBirthdayParts(this._draft.birthday);
          const dy = String(el.value || '');
          this._draft.birthday = cur.month && dy ? `${cur.month}-${dy}` : '';
          this._recomputeDirty();
          this._render();
        }
      });
    }

    _syncSaveBarState() {
      const saveBtn = this.shadowRoot && this.shadowRoot.querySelector('[data-act="save-user"]');
      const discardBtn = this.shadowRoot && this.shadowRoot.querySelector('[data-act="discard"]');
      const statusTxt = this.shadowRoot && this.shadowRoot.querySelector('#admSaveStatusText');
      if (saveBtn) saveBtn.disabled = this._saving || !this._dirty;
      if (discardBtn) discardBtn.style.display = this._dirty ? '' : 'none';
      if (statusTxt) {
        statusTxt.textContent = this._dirty
          ? 'Unsaved changes — save to update Lovelace visibility & sidebar defaults immediately.'
          : 'All settings are synced with Home Assistant.';
      }
    }

    _renderRosterOnly() {
      const listEl = this.shadowRoot && this.shadowRoot.querySelector('#admRosterList');
      if (!listEl) return;
      listEl.innerHTML = this._buildRosterItemsHtml();
    }

    // === Preset Detection & View Renderers (Roster, Editor, Matrix) ===

    // Match the current draft against canonical presets (accounting for admin-only
    // dashboard differences) so the active preset pill highlights accurately.
    _detectDraftPreset(draft, user) {
      if (!draft || !user) return 'custom';
      const compareKeys = [
        'kid_mode',
        'allow_assist',
        'allow_privacy_mode',
        'allow_sidebar_groups',
        'allow_ha_system_panels',
        'shopping_kid_mode',
        'games_admin_controls',
        'security_admin_controls',
        'default_panel',
      ];
      const draftSet = new Set(Array.isArray(draft.allowed_dashboards) ? draft.allowed_dashboards : []);
      for (const p of this._getPresets()) {
        if (!p || !p.policy) continue;
        if (user.is_admin && p.id === 'kid') continue;
        const ref = clonePolicy(p.policy);
        if (user.is_admin) {
          if (!ref.allowed_dashboards.includes('dashboard-admin')) {
            ref.allowed_dashboards.push('dashboard-admin');
          }
          ref.allow_ha_system_panels = true;
          ref.kid_mode = false;
        } else {
          ref.allowed_dashboards = ref.allowed_dashboards.filter((d) => d !== 'dashboard-admin');
        }
        const refSet = new Set(ref.allowed_dashboards);
        if (refSet.size !== draftSet.size) continue;
        let allMatch = true;
        for (const id of refSet) {
          if (!draftSet.has(id)) {
            allMatch = false;
            break;
          }
        }
        if (!allMatch) continue;
        if (compareKeys.every((k) => draft[k] === ref[k])) {
          return p.id;
        }
      }
      return 'custom';
    }

    _buildUserBadgeHtml(u, presetOverride = '') {
      const pol = u.policy || {};
      const preset = presetOverride || pol.preset || 'adult';
      if (u.is_owner) return '<span class="hub-pill ok">👑 Owner</span>';
      if (u.is_admin) return '<span class="hub-pill sky">🛡️ Admin</span>';
      if (preset === 'kid') return '<span class="hub-pill warn">🧒 Kid Mode</span>';
      if (preset === 'guest') return '<span class="hub-pill purple">👥 Family / Guest</span>';
      if (preset === 'adult') return '<span class="hub-pill ok">🏠 Full Access</span>';
      if (pol.kid_mode) return '<span class="hub-pill warn">🧒 Kid · Custom</span>';
      return '<span class="hub-pill sky">🎛️ Custom</span>';
    }

    _buildRosterItemsHtml() {
      const users = this._getUsers();
      const q = this._search.trim().toLowerCase();
      const totalNonAdmin = this._getDashboards().filter((d) => !d.admin_only).length;
      const filtered = q
        ? users.filter((u) => String(u.name || '').toLowerCase().includes(q))
        : users;
      if (!filtered.length) {
        return '<div class="hub-empty">No matching Home Assistant users.</div>';
      }
      return filtered.map((u) => {
        const isSel = u.user_id === this._selectedUid;
        const pol = u.policy || {};
        const enabledCnt = Array.isArray(pol.allowed_dashboards) ? pol.allowed_dashboards.length : 0;
        const maxCnt = u.is_admin ? this._getDashboards().length : totalNonAdmin;
        const avCls = u.is_admin ? 'admin' : (pol.kid_mode ? 'kid' : '');
        const avInner = u.entity_picture
          ? `<img src="${this._esc(u.entity_picture)}" alt="${this._esc(u.name)}" />`
          : this._esc(initialsFor(u.name));
        const bdayLabel = formatBirthdayLabel(pol.birthday);
        return `
          <button type="button" class="adm-user-btn ${isSel ? 'active' : ''}" data-act="select-user" data-uid="${this._esc(u.user_id)}">
            <div class="adm-avatar ${avCls}" data-privacy-mask="${u.entity_picture ? 'blur' : 'initials'}">${avInner}</div>
            <div class="adm-user-meta">
              <div class="adm-user-name">
                <span data-privacy-mask="name">${this._esc(u.name)}</span>
                ${isSel && this._dirty ? '<span class="adm-dirty-dot" title="Unsaved changes"></span>' : ''}
              </div>
              <div class="adm-user-sub">
                ${this._buildUserBadgeHtml(u)}
                <span>${enabledCnt}/${maxCnt} views</span>
                ${bdayLabel ? `<span>· 🎂 ${this._esc(bdayLabel)}</span>` : ''}
              </div>
            </div>
          </button>
        `;
      }).join('');
    }

    _buildEditorHtml() {
      const user = this._getSelectedUser();
      const draft = this._draft;
      if (!user || !draft) {
        return '<div class="hub-card"><div class="hub-empty">Select a user from the roster to configure their dashboards and permissions.</div></div>';
      }

      const dashboards = this._getDashboards();
      const presets = this._getPresets();
      const enabledSet = new Set(draft.allowed_dashboards || []);
      const enabledDashObjs = dashboards.filter((d) => enabledSet.has(d.id));
      const avCls = user.is_admin ? 'admin' : (draft.kid_mode ? 'kid' : '');
      const avInner = user.entity_picture
        ? `<img src="${this._esc(user.entity_picture)}" alt="${this._esc(user.name)}" />`
        : this._esc(initialsFor(user.name));

      const dashGroupsHtml = GROUP_META.map((grp) => {
        const items = dashboards.filter((d) => {
          if (d.group !== grp.id) return false;
          if (d.admin_only && !user.is_admin) return false;
          return true;
        });
        if (!items.length) return '';
        return `
          <div class="adm-group-lbl"><span>${grp.icon}</span><span>${this._esc(grp.label)}</span></div>
          <div class="adm-dash-grid">
            ${items.map((d) => {
              const isOn = enabledSet.has(d.id);
              const isLockedAdmin = Boolean(d.admin_only && user.is_admin);
              const isDefault = draft.default_panel === d.id;
              return `
                <button type="button"
                  class="adm-toggle-card ${isOn ? 'on' : ''}"
                  data-act="toggle-dash"
                  data-did="${this._esc(d.id)}"
                  ${isLockedAdmin ? 'disabled' : ''}>
                  <div class="adm-tc-left">
                    <div class="adm-tc-ic">${d.icon}</div>
                    <div style="min-width:0">
                      <div class="adm-tc-name">
                        <span>${this._esc(d.title)}</span>
                        ${isDefault ? '<span class="hub-pill sky" style="font-size:10px;padding:1px 6px;">★ Default</span>' : ''}
                        ${isLockedAdmin ? '<span class="hub-pill warn" style="font-size:10px;padding:1px 6px;">Admin Lock</span>' : ''}
                      </div>
                      <div class="adm-tc-desc">${this._esc(d.description)}</div>
                    </div>
                  </div>
                  <span class="adm-switch" aria-hidden="true"></span>
                </button>
              `;
            }).join('')}
          </div>
        `;
      }).join('');

      const featuresHtml = FEATURE_TOGGLES.map((f) => {
        const rawVal = Boolean(draft[f.key]);
        const visualOn = f.invert ? !rawVal : rawVal;
        const locked = Boolean(f.adminLock && user.is_admin);
        return `
          <button type="button"
            class="adm-toggle-card ${visualOn ? 'on' : ''}"
            data-act="toggle-feat"
            data-fkey="${this._esc(f.key)}"
            data-invert="${f.invert ? '1' : '0'}"
            ${locked ? 'disabled' : ''}>
            <div class="adm-tc-left">
              <div class="adm-tc-ic">${f.icon}</div>
              <div style="min-width:0">
                <div class="adm-tc-name">
                  <span>${this._esc(f.title)}</span>
                  ${locked ? '<span class="hub-pill warn" style="font-size:10px;padding:1px 6px;">Admin Lock</span>' : ''}
                </div>
                <div class="adm-tc-desc">${this._esc(f.desc)}</div>
              </div>
            </div>
            <span class="adm-switch" aria-hidden="true"></span>
          </button>
        `;
      }).join('');

      const bdayParts = parseBirthdayParts(draft.birthday);
      const bdayLabel = formatBirthdayLabel(draft.birthday);

      return `
        <div class="adm-editor">
          <!-- Selected User Header & Quick Presets -->
          <div class="hub-card">
            <div class="adm-section-head" style="margin-bottom:0">
              <div style="display:flex;align-items:center;gap:12px;min-width:0;">
                <div class="adm-avatar ${avCls}" data-privacy-mask="${user.entity_picture ? 'blur' : 'initials'}" style="width:46px;height:46px;font-size:16px;">${avInner}</div>
                <div style="min-width:0;">
                  <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
                    <span data-privacy-mask="name" style="font-size:16px;font-weight:800;color:#f8fafc;">${this._esc(user.name)}</span>
                    ${this._buildUserBadgeHtml({ ...user, policy: draft }, this._detectDraftPreset(draft, user))}
                    ${bdayLabel ? `<span class="hub-pill purple">🎂 ${this._esc(bdayLabel)}</span>` : ''}
                    ${this._dirty ? '<span class="hub-pill warn">● Unsaved</span>' : ''}
                    ${user.person_state ? `<span class="hub-pill muted">📍 ${this._esc(user.person_state)}</span>` : ''}
                  </div>
                  <div class="adm-section-sub">
                    HA User ID: <code data-privacy-mask="id">${this._esc(user.user_id)}</code>
                    ${user.policy && user.policy.updated_at ? ` · Updated ${this._esc(window.HubCore ? window.HubCore.fmt.ago(user.policy.updated_at) : user.policy.updated_at)}` : ''}
                  </div>
                </div>
              </div>
              <div class="hub-btn-row">
                ${(user.is_custom && user.policy && user.policy.preset === 'custom') ? `<button type="button" class="hub-btn ghost sm" data-act="reset-user" ${this._saving ? 'disabled' : ''}>↩️ Reset to Default</button>` : ''}
                ${(!user.is_owner && user.user_id !== ((this._hass && this._hass.user && this._hass.user.id) || '')) ? `<button type="button" class="hub-btn danger sm" data-act="delete-user" ${this._saving ? 'disabled' : ''}>🗑️ Delete User</button>` : ''}
              </div>
            </div>

            <div class="adm-preset-row">
              ${(() => {
                const activePreset = this._detectDraftPreset(draft, user);
                return presets.map((p) => {
                  const isAct = activePreset === p.id;
                  const disabled = Boolean(user.is_admin && p.id === 'kid');
                  return `
                    <button type="button" class="adm-preset-btn ${isAct ? 'active' : ''}" aria-pressed="${isAct ? 'true' : 'false'}" data-act="preset" data-preset="${this._esc(p.id)}" ${disabled ? 'disabled' : ''}>
                      <div class="adm-preset-name" style="justify-content:space-between;width:100%;">
                        <span style="display:inline-flex;align-items:center;gap:6px;"><span>${p.icon}</span><span>${this._esc(p.label)}</span></span>
                        ${isAct ? '<span class="hub-pill sky" style="font-size:10px;padding:1px 7px;">✓ Selected</span>' : ''}
                      </div>
                      <div class="adm-preset-desc">${this._esc(p.description)}</div>
                    </button>
                  `;
                }).join('');
              })()}
            </div>
          </div>

          <!-- Dashboards Access Matrix -->
          <div class="hub-card">
            <div class="adm-section-head">
              <div>
                <div class="adm-section-title">📊 Allowed Dashboards (${enabledDashObjs.length})</div>
                <div class="adm-section-sub">Controls native HA Lovelace visibility, sidebar menu items, Quick Jump pills &amp; URL route enforcement.</div>
              </div>
              <div class="hub-btn-row">
                <button type="button" class="hub-btn xs" data-act="bulk-dash" data-mode="all">Select All</button>
                <button type="button" class="hub-btn xs" data-act="bulk-dash" data-mode="kid">🧒 Kid Defaults</button>
                <button type="button" class="hub-btn xs ghost" data-act="bulk-dash" data-mode="minimal">Minimal</button>
              </div>
            </div>

            ${dashGroupsHtml}

            <div class="adm-landing-row">
              <div class="hub-field">
                <label for="admDefaultPanelSelect">Default Landing Dashboard</label>
                <select id="admDefaultPanelSelect" class="hub-select">
                  ${enabledDashObjs.map((d) => `
                    <option value="${this._esc(d.id)}" ${draft.default_panel === d.id ? 'selected' : ''}>
                      ${d.icon} ${this._esc(d.title)} (${this._esc(d.path)})
                    </option>
                  `).join('')}
                </select>
              </div>
              <div class="hub-field">
                <label for="admBirthdayMonth">🎂 Birthday (Optional · Auto Confetti)</label>
                <div class="adm-bday-row">
                  <select id="admBirthdayMonth" class="hub-select">${buildBirthdayMonthOptions(bdayParts.month)}</select>
                  <select id="admBirthdayDay" class="hub-select" ${!bdayParts.month ? 'disabled' : ''}>${buildBirthdayDayOptions(bdayParts.month, bdayParts.day)}</select>
                </div>
              </div>
              <div class="hub-field">
                <label for="admNotesInput">Admin Note (Optional)</label>
                <input id="admNotesInput" class="hub-input" type="text" maxlength="160" placeholder="e.g. Tablet profile, school & games access" value="${this._esc(draft.notes || '')}" />
              </div>
            </div>
          </div>

          <!-- Kid Settings & Feature Permissions -->
          <div class="hub-card">
            <div class="adm-section-head">
              <div>
                <div class="adm-section-title">🧒 Kid Settings &amp; Feature Permissions</div>
                <div class="adm-section-sub">Toggle Kid Mode for one-click kid-safe defaults, or customize individual capabilities below.</div>
              </div>
            </div>

            <button type="button"
              class="adm-toggle-card kid-hero ${draft.kid_mode ? 'on' : ''}"
              data-act="toggle-kid-mode"
              ${user.is_admin ? 'disabled' : ''}>
              <div class="adm-tc-left">
                <div class="adm-tc-ic" style="font-size:19px;">🧒</div>
                <div style="min-width:0">
                  <div class="adm-tc-name">
                    <span>Kid Mode</span>
                    ${draft.kid_mode ? '<span class="hub-pill warn" style="font-size:10px;padding:1px 6px;">ACTIVE</span>' : ''}
                    ${user.is_admin ? '<span class="hub-pill muted" style="font-size:10px;padding:1px 6px;">Disabled for HA Admins</span>' : ''}
                  </div>
                  <div class="adm-tc-desc">
                    Enables kid-friendly experience: Shopping Kids Requests mode, flat sidebar, disables Gemini Assist, Game Server VM admin controls &amp; HA system menus (each option can still be fine-tuned below).
                  </div>
                </div>
              </div>
              <span class="adm-switch" aria-hidden="true"></span>
            </button>

            <div class="adm-feature-grid">
              ${featuresHtml}
            </div>
          </div>

          <!-- Effective Sidebar Preview -->
          <div class="hub-card">
            <div class="adm-section-title" style="margin-bottom:8px;">👁️ Effective Sidebar Preview for <span data-privacy-mask="name">${this._esc(user.name)}</span></div>
            <div class="adm-preview-strip">
              ${enabledDashObjs.map((d) => `
                <span class="hub-pill ${draft.default_panel === d.id ? 'sky' : ''}">
                  ${d.icon} ${this._esc(d.title)}${draft.default_panel === d.id ? ' ★' : ''}
                </span>
              `).join('')}
              ${draft.allow_assist ? '<span class="hub-pill ok">✨ Gemini Assist</span>' : '<span class="hub-pill muted">🚫 No Gemini</span>'}
              ${draft.shopping_kid_mode ? '<span class="hub-pill warn">🛒 Kids Requests</span>' : ''}
              ${!draft.allow_sidebar_groups ? '<span class="hub-pill purple">📋 Flat Sidebar</span>' : ''}
            </div>
          </div>

          <!-- Sticky Save Bar -->
          <div class="adm-save-bar">
            <div id="admSaveStatusText" style="font-size:12.5px;font-weight:700;color:${this._dirty ? '#fde68a' : '#94a3b8'};">
              ${this._dirty
                ? 'Unsaved changes — save to update Lovelace visibility & sidebar defaults immediately.'
                : 'All settings are synced with Home Assistant.'}
            </div>
            <div class="hub-btn-row">
              <button type="button" class="hub-btn ghost sm" data-act="discard" style="${this._dirty ? '' : 'display:none'}">Discard</button>
              <button type="button" class="hub-btn primary" data-act="save-user" ${(this._saving || !this._dirty) ? 'disabled' : ''}>
                ${this._saving ? '⏳ Saving…' : '💾 Save & Apply to HA'}
              </button>
            </div>
          </div>
        </div>
      `;
    }

    _buildMatrixHtml() {
      const users = this._getUsers();
      const dashboards = this._getDashboards();
      if (!users.length) {
        return '<div class="hub-card"><div class="hub-empty">No active Home Assistant users found.</div></div>';
      }
      return `
        <div class="hub-card">
          <div class="adm-section-head">
            <div>
              <div class="adm-section-title">📊 Household Access Matrix</div>
              <div class="adm-section-sub">Tap any user row to edit their dashboards and Kid Mode settings.</div>
            </div>
          </div>
          <div class="adm-matrix-wrap">
            <table class="adm-matrix">
              <thead>
                <tr>
                  <th>User</th>
                  <th>Profile</th>
                  <th>Kid</th>
                  <th>Gemini</th>
                  <th>Shop Kid</th>
                  ${dashboards.map((d) => `<th title="${this._esc(d.title)}">${d.icon}<br/>${this._esc(d.title)}</th>`).join('')}
                </tr>
              </thead>
              <tbody>
                ${users.map((u) => {
                  const pol = u.policy || {};
                  const allow = new Set(pol.allowed_dashboards || []);
                  return `
                    <tr class="clickable" data-act="select-user" data-uid="${this._esc(u.user_id)}">
                      <td><strong data-privacy-mask="name">${this._esc(u.name)}</strong></td>
                      <td>${this._buildUserBadgeHtml(u)}</td>
                      <td>${pol.kid_mode ? '<span class="hub-pill warn">🧒</span>' : '<span class="adm-cell-off">—</span>'}</td>
                      <td>${pol.allow_assist ? '<span class="adm-cell-on">✓</span>' : '<span class="adm-cell-off">—</span>'}</td>
                      <td>${pol.shopping_kid_mode ? '<span class="hub-pill warn">✓</span>' : '<span class="adm-cell-off">—</span>'}</td>
                      ${dashboards.map((d) => {
                        const has = allow.has(d.id);
                        const isDef = pol.default_panel === d.id;
                        return `<td title="${this._esc(d.title)}${isDef ? ' (Default)' : ''}">${has ? `<span class="adm-cell-on">${isDef ? '★' : '✓'}</span>` : '<span class="adm-cell-off">—</span>'}</td>`;
                      }).join('')}
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `;
    }

    _render() {
      if (!this.shadowRoot) return;
      if (window.HubUI && typeof window.HubUI.inject === 'function') {
        window.HubUI.inject(this.shadowRoot, EXTRA_CSS);
      }

      let container = this.shadowRoot.getElementById('adm-root');
      if (!container) {
        container = document.createElement('div');
        container.id = 'adm-root';
        container.className = 'adm-wrap';
        this.shadowRoot.appendChild(container);
      }
      this._bindEvents();

      if (!this._isAdmin()) {
        container.innerHTML = `
          <div class="hub-card adm-locked-card">
            <div style="font-size:40px;">🔒</div>
            <div style="font-size:17px;font-weight:800;color:#f8fafc;">Administrator Access Required</div>
            <div style="font-size:13px;color:#94a3b8;max-width:420px;line-height:1.5;">
              User dashboard visibility and Kid Mode settings can only be viewed or modified by a Home Assistant administrator.
            </div>
          </div>
        `;
        return;
      }

      const users = this._getUsers();
      const kidCount = users.filter((u) => u.policy && u.policy.kid_mode).length;
      const restrictedCount = users.filter((u) => u.policy && u.policy.restricted).length;
      const pver = (this._data && this._data.policy_version) || 1;

      const topbarHtml = `
        <div class="hub-topbar">
          <div class="adm-title-block">
            <div class="adm-emblem">🔐</div>
            <div style="min-width:0">
              <div class="adm-title">User &amp; Access Admin</div>
              <div class="adm-sub">
                <span>Per-user dashboard access, Kid Mode &amp; permissions</span>
                <span>· Policy v${pver}</span>
              </div>
            </div>
          </div>
          <div class="hub-kpi-row">
            <span class="hub-pill sky">👥 ${users.length} User${users.length === 1 ? '' : 's'}</span>
            ${kidCount > 0 ? `<span class="hub-pill warn">🧒 ${kidCount} Kid Mode</span>` : ''}
            ${restrictedCount > 0 ? `<span class="hub-pill purple">🔒 ${restrictedCount} Restricted</span>` : ''}
            <button type="button" class="hub-btn primary sm" data-act="add-user">＋ Add User</button>
            <button type="button" class="hub-btn sm" data-act="apply-all" ${this._applyingAll ? 'disabled' : ''}>
              ${this._applyingAll ? '⏳ Syncing…' : '🔄 Re-Apply All'}
            </button>
            <button type="button" class="hub-btn sm" data-act="refresh" ${this._loading ? 'disabled' : ''}>
              ${this._loading ? '⟳ Loading…' : '↻ Refresh'}
            </button>
          </div>
        </div>
      `;

      const tabsHtml = `
        <div class="hub-tabs">
          <button type="button" class="hub-tab ${this._activeTab === 'editor' ? 'active' : ''}" data-act="tab" data-tab="editor">👥 User Editor</button>
          <button type="button" class="hub-tab ${this._activeTab === 'matrix' ? 'active' : ''}" data-act="tab" data-tab="matrix">📊 Access Matrix</button>
        </div>
      `;

      let bodyHtml = '';
      if (this._error) {
        bodyHtml = `
          <div class="hub-card" style="border-color:rgba(248,113,113,0.45);background:rgba(239,68,68,0.12);">
            <div style="font-weight:800;color:#fecaca;">⚠️ ${this._esc(this._error)}</div>
            <div style="margin-top:8px;">
              <button type="button" class="hub-btn sm" data-act="refresh">↻ Try Again</button>
            </div>
          </div>
        `;
      } else if (!this._data && this._loading) {
        bodyHtml = `
          <div class="hub-card" style="display:flex;align-items:center;gap:12px;padding:24px 18px;">
            <span class="hub-spinner" style="width:20px;height:20px;"></span>
            <div style="font-size:14px;font-weight:700;color:#e2e8f0;">Loading Home Assistant users &amp; access policies…</div>
          </div>
        `;
      } else if (this._activeTab === 'matrix') {
        bodyHtml = this._buildMatrixHtml();
      } else {
        bodyHtml = `
          <div class="adm-split">
            <div class="hub-card adm-roster">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                <div class="adm-section-title">👥 Home Assistant Users</div>
                <button type="button" class="hub-btn primary xs" data-act="add-user">＋ Add</button>
              </div>
              <input id="admSearchInput" class="hub-input" type="search" placeholder="Filter users…" value="${this._esc(this._search)}" />
              <div id="admRosterList" class="adm-roster-list">
                ${this._buildRosterItemsHtml()}
              </div>
            </div>
            ${this._buildEditorHtml()}
          </div>
        `;
      }

      container.innerHTML = `${topbarHtml}${tabsHtml}${bodyHtml}`;
    }
  }

  // === Custom Element Registration ===

  const register = () => {
    if (window.HubCore && typeof window.HubCore.registerCard === 'function') {
      window.HubCore.registerCard(
        'unified-admin-hub',
        UnifiedAdminHub,
        ADMIN_HUB_VER,
        {
          name: 'Home Hub — User & Access Admin',
          description: 'Admin-only console to configure per-user dashboard access, Kid Mode, and feature permissions.',
        },
        (el, ver) => {
          el._adminHubVersion = ver;
          if (typeof el._render === 'function') el._render();
        }
      );
    } else if (!customElements.get('unified-admin-hub')) {
      customElements.define('unified-admin-hub', UnifiedAdminHub);
    }
  };

  register();
})();
