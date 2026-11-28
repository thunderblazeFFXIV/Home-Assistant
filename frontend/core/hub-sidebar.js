/**
 * Home Hub — Dedicated Sidebar Controller & Panel Icon Registry (hub-sidebar.js) v3
 *
 * Load order: Core `extra_module` loaded after `ha-seasonal-themes.js` (`window.HubTheme`) and
 * `hub-core.js` (`window.HubAccess`), and before `hub-shell.js` (which consumes `PANEL_ICONS`,
 * `PAGE_TITLE_ICON_CSS`, and `injectPageTitleIcon` from `window.HubSidebar`).
 *
 * Extracted from ha-seasonal-themes.js into its own focused core module (`window.HubSidebar`):
 *  - Subscribes to `window.HubTheme` and receives active theme & brand FX settings
 *  - Themes `ha-sidebar` shadowRoot & injects animated corner brand emblems into `.menu`
 *  - Injects full-color multi-tone SVG icons into sidebar items (and exports shared panel
 *    icon resolvers + `injectPageTitleIcon` so `HubShell` reuses the exact same registry)
 *  - Coordinates `HubAccess.applySidebarRestriction` & `HubAccess.enforceRoute`
 *  - Manages Option B collapsible sidebar expanders (Home & Family, Controllers, System)
 *    with `localStorage` persistence, desktop collapsed-rail dividers, HA edit-mode
 *    step-aside, and automatic header suppression for restricted users.
 */
(() => {
  const HUB_SIDEBAR_VER = 5;
  if (window.__hubSidebarVer && window.__hubSidebarVer >= HUB_SIDEBAR_VER) {
    return;
  }
  window.__hubSidebarVer = HUB_SIDEBAR_VER;

  if (typeof window.__hubSidebarCleanup === 'function') {
    try { window.__hubSidebarCleanup(); } catch (_) {}
  }

  // === Sidebar Group Configuration ===

  const SB_STORAGE_KEY = 'hub_sidebar_collapsed_v1';
  const SB_GROUPS = [
    {
      id: 'home_family',
      label: 'Home & Family',
      order: 100,
      defaultCollapsed: false,
      keys: ['overview', 'map', 'calendar', 'school', 'shopping', 'meals'],
    },
    {
      id: 'controllers',
      label: 'Controllers',
      order: 200,
      defaultCollapsed: false,
      keys: ['cameras', 'remote', 'music', 'cleaning', 'vehicles', 'games'],
    },
    {
      id: 'system',
      label: 'System',
      order: 300,
      defaultCollapsed: true,
      keys: ['network', 'security', 'admin', 'activity', 'history', 'energy', 'media', 'todo', 'matter', 'file_editor', 'devtools'],
    },
  ];

  // === Full-Color Panel Icon Registry ===

  // Multi-color full-illustration SVG icons shared across Sidebar + Page Header Titles
  const PANEL_ICONS = {
    overview: {
      rgb: '56, 189, 248',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 11.5L12 4l9 7.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 19.5v-8z" fill="#38bdf8"/><path d="M1.8 11.6L12 3l10.2 8.6-1.4 1.6L12 5.8 3.2 13.2z" fill="#fb7185"/><rect x="9.5" y="13.5" width="5" height="7.5" rx="1" fill="#f59e0b"/><rect x="5.3" y="12.5" width="3" height="3" rx="0.6" fill="#fef08a"/><rect x="15.7" y="12.5" width="3" height="3" rx="0.6" fill="#fef08a"/></svg>`,
    },
    map: {
      rgb: '129, 140, 248',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 6.5l5.5-2v13l-5.5 2z" fill="#34d399"/><path d="M8.5 4.5l7 2.5v13l-7-2.5z" fill="#38bdf8"/><path d="M15.5 7l5.5-2v13l-5.5 2z" fill="#818cf8"/><path d="M12 3.5a3.5 3.5 0 0 1 3.5 3.5c0 2.6-3.5 6.2-3.5 6.2S8.5 9.6 8.5 7A3.5 3.5 0 0 1 12 3.5z" fill="#f43f5e"/><circle cx="12" cy="7" r="1.3" fill="#ffffff"/></svg>`,
    },
    cameras: {
      rgb: '34, 211, 238',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><rect x="2.5" y="6.5" width="14.5" height="10" rx="2.4" fill="#e2e8f0"/><path d="M17 9.2l4.5-2.4v9.4L17 13.8z" fill="#94a3b8"/><circle cx="9.2" cy="11.5" r="3.4" fill="#0f172a"/><circle cx="9.2" cy="11.5" r="2.1" fill="#22d3ee"/><circle cx="8.5" cy="10.8" r="0.7" fill="#ffffff"/><circle cx="14.5" cy="8.7" r="1.1" fill="#ef4444"/><rect x="6" y="17.5" width="6" height="2" rx="1" fill="#64748b"/></svg>`,
    },
    remote: {
      rgb: '192, 132, 252',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><rect x="6.5" y="2" width="11" height="20" rx="3.2" fill="#334155" stroke="#94a3b8" stroke-width="0.9"/><circle cx="9.5" cy="5.2" r="1.3" fill="#ef4444"/><circle cx="14.5" cy="5.2" r="1.1" fill="#38bdf8"/><circle cx="12" cy="11" r="3.4" fill="#a855f7"/><circle cx="12" cy="11" r="1.4" fill="#fef08a"/><rect x="8.5" y="16" width="2.8" height="1.8" rx="0.8" fill="#34d399"/><rect x="12.7" y="16" width="2.8" height="1.8" rx="0.8" fill="#fb923c"/><rect x="8.5" y="18.7" width="7" height="1.4" rx="0.7" fill="#60a5fa"/></svg>`,
    },
    music: {
      rgb: '244, 114, 182',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><circle cx="12" cy="12" r="9.5" fill="#1e1b4b" stroke="#f472b6" stroke-width="1.4"/><path d="M10 15.5V7.6l8-1.8v7.7" fill="none" stroke="#f472b6" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M10 9.6l8-1.8" stroke="#38bdf8" stroke-width="1.6"/><circle cx="8.2" cy="15.8" r="2.3" fill="#fb7185"/><circle cx="16.2" cy="13.8" r="2.3" fill="#c084fc"/></svg>`,
    },
    cleaning: {
      rgb: '52, 211, 153',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><circle cx="12" cy="12.5" r="8.5" fill="#e2e8f0" stroke="#94a3b8" stroke-width="1"/><circle cx="12" cy="12.5" r="6.2" fill="#1e293b"/><circle cx="12" cy="12.5" r="4.2" fill="none" stroke="#34d399" stroke-width="1.6"/><circle cx="12" cy="12.5" r="2.1" fill="#38bdf8"/><path d="M5 17.5L2.5 20M19 17.5l2.5 2.5" stroke="#fbbf24" stroke-width="1.8" stroke-linecap="round"/><rect x="10.2" y="5.6" width="3.6" height="1.6" rx="0.8" fill="#34d399"/></svg>`,
    },
    vehicles: {
      rgb: '251, 113, 133',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M4 13l2.2-5.2A2.2 2.2 0 0 1 8.2 6.5h7.6a2.2 2.2 0 0 1 2 1.3L20 13v5a1.5 1.5 0 0 1-1.5 1.5h-1A1.5 1.5 0 0 1 16 18v-1H8v1a1.5 1.5 0 0 1-1.5 1.5h-1A1.5 1.5 0 0 1 4 18v-5z" fill="#ef4444"/><path d="M7.2 8.2h9.6l1.3 3.3H5.9z" fill="#7dd3fc"/><circle cx="7" cy="14.2" r="1.3" fill="#fef08a"/><circle cx="17" cy="14.2" r="1.3" fill="#fef08a"/><path d="M12.6 10.6l-2.1 2.7h1.6l-.7 2.5 2.3-2.9h-1.6z" fill="#facc15"/></svg>`,
    },
    school: {
      rgb: '251, 191, 36',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><rect x="3.5" y="4" width="17" height="14.5" rx="2.6" fill="#fbbf24"/><rect x="5.2" y="7" width="13.6" height="5.2" rx="1" fill="#38bdf8"/><line x1="12" y1="7" x2="12" y2="12.2" stroke="#1e293b" stroke-width="1.2"/><circle cx="7.2" cy="15.2" r="1.3" fill="#ffffff"/><circle cx="16.8" cy="15.2" r="1.3" fill="#ffffff"/><rect x="5.5" y="18.2" width="2.8" height="2.3" rx="0.9" fill="#334155"/><rect x="15.7" y="18.2" width="2.8" height="2.3" rx="0.9" fill="#334155"/><circle cx="7" cy="5.4" r="0.9" fill="#ef4444"/><circle cx="17" cy="5.4" r="0.9" fill="#ef4444"/></svg>`,
    },
    calendar: {
      rgb: '251, 146, 60',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><rect x="3" y="4.5" width="18" height="16.5" rx="2.6" fill="#f8fafc"/><path d="M3 7.1A2.6 2.6 0 0 1 5.6 4.5h12.8A2.6 2.6 0 0 1 21 7.1V9.5H3V7.1z" fill="#ef4444"/><rect x="7" y="2.5" width="2" height="4" rx="1" fill="#94a3b8"/><rect x="15" y="2.5" width="2" height="4" rx="1" fill="#94a3b8"/><rect x="6" y="12" width="3" height="2.6" rx="0.7" fill="#38bdf8"/><rect x="10.5" y="12" width="3" height="2.6" rx="0.7" fill="#f59e0b"/><rect x="15" y="12" width="3" height="2.6" rx="0.7" fill="#a855f7"/><rect x="6" y="16" width="3" height="2.6" rx="0.7" fill="#10b981"/><rect x="10.5" y="16" width="3" height="2.6" rx="0.7" fill="#fb7185"/></svg>`,
    },
    shopping: {
      rgb: '52, 211, 153',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 4.5h2.4l1.1 3h13.2a1.3 1.3 0 0 1 1.25 1.65l-1.5 5.4a1.6 1.6 0 0 1-1.54 1.15H8.6a1.6 1.6 0 0 1-1.54-1.15L4.8 6.5H3a1 1 0 1 1 0-2z" fill="#34d399"/><path d="M8.5 7.5l1.2-3h3.2l.8 3z" fill="#fb7185"/><path d="M13.5 7.5l.6-2.4h3l.5 2.4z" fill="#fbbf24"/><path d="M8.4 10.2h9.8" stroke="#ecfdf5" stroke-width="1.3" stroke-linecap="round"/><path d="M9.2 12.8h8" stroke="#a7f3d0" stroke-width="1.3" stroke-linecap="round"/><circle cx="9.3" cy="19" r="1.9" fill="#38bdf8" stroke="#f8fafc" stroke-width="0.9"/><circle cx="17.2" cy="19" r="1.9" fill="#f472b6" stroke="#f8fafc" stroke-width="0.9"/></svg>`,
    },
    meals: {
      rgb: '245, 158, 11',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 6.2A2.2 2.2 0 0 1 5.2 4H11a2 2 0 0 1 2 2v13.2a1.8 1.8 0 0 0-1.6-.9H4.8A1.8 1.8 0 0 1 3 16.5V6.2z" fill="#fef3c7" stroke="#f59e0b" stroke-width="1.2"/><path d="M21 6.2A2.2 2.2 0 0 0 18.8 4H13a2 2 0 0 0-2 2v13.2a1.8 1.8 0 0 1 1.6-.9h6.6a1.8 1.8 0 0 0 1.8-1.8V6.2z" fill="#fde68a" stroke="#d97706" stroke-width="1.2"/><path d="M15.2 4v6.2l1.6-1.2 1.6 1.2V4z" fill="#ef4444"/><line x1="5.5" y1="8.2" x2="9.6" y2="8.2" stroke="#b45309" stroke-width="1.3" stroke-linecap="round"/><line x1="5.5" y1="11.2" x2="9.6" y2="11.2" stroke="#b45309" stroke-width="1.3" stroke-linecap="round"/><line x1="5.5" y1="14.2" x2="8.4" y2="14.2" stroke="#b45309" stroke-width="1.3" stroke-linecap="round"/><circle cx="16.8" cy="13.8" r="2.2" fill="#10b981"/><path d="M16.8 11.8c.5-.8 1.4-1.2 2.1-1" stroke="#059669" stroke-width="1.1" fill="none" stroke-linecap="round"/></svg>`,
    },
    network: {
      rgb: '45, 212, 191',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><circle cx="12" cy="12" r="8.5" fill="#0ea5e9" opacity="0.22"/><circle cx="12" cy="12" r="8.5" fill="none" stroke="#2dd4bf" stroke-width="1.5"/><ellipse cx="12" cy="12" rx="4" ry="8.5" fill="none" stroke="#38bdf8" stroke-width="1.3"/><line x1="3.8" y1="9.5" x2="20.2" y2="9.5" stroke="#38bdf8" stroke-width="1.2"/><line x1="3.8" y1="14.5" x2="20.2" y2="14.5" stroke="#38bdf8" stroke-width="1.2"/><circle cx="12" cy="4.2" r="1.8" fill="#4ade80"/><circle cx="19.3" cy="14.8" r="1.8" fill="#fbbf24"/><circle cx="5.2" cy="15.2" r="1.8" fill="#f472b6"/></svg>`,
    },
    security: {
      rgb: '52, 211, 153',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M12 2.6l7.5 3.1v5.6c0 4.9-3.2 9.1-7.5 10.6-4.3-1.5-7.5-5.7-7.5-10.6V5.7L12 2.6z" fill="#0f172a" stroke="#34d399" stroke-width="1.5" stroke-linejoin="round"/><path d="M12 4.3l5.8 2.4v4.6c0 3.8-2.4 7.2-5.8 8.5V4.3z" fill="#10b981" opacity="0.28"/><circle cx="11.2" cy="11.3" r="2.7" fill="none" stroke="#38bdf8" stroke-width="1.7"/><path d="M13.2 13.3l2.4 2.4" stroke="#fbbf24" stroke-width="1.9" stroke-linecap="round"/><circle cx="11.2" cy="11.3" r="0.9" fill="#34d399"/></svg>`,
    },
    admin: {
      rgb: '245, 158, 11',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M12 2.5l7.4 3v5.7c0 4.8-3.1 8.9-7.4 10.3C7.7 20.1 4.6 16 4.6 11.2V5.5L12 2.5z" fill="#1e1b4b" stroke="#fbbf24" stroke-width="1.5" stroke-linejoin="round"/><circle cx="12" cy="9.4" r="2.4" fill="#38bdf8"/><path d="M7.8 15.8c.7-2.1 2.3-3.1 4.2-3.1s3.5 1 4.2 3.1" fill="none" stroke="#f59e0b" stroke-width="1.9" stroke-linecap="round"/></svg>`,
    },
    games: {
      rgb: '168, 85, 247',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M6.8 7.5h10.4a4.2 4.2 0 0 1 4.1 3.4l.8 4.4a2.9 2.9 0 0 1-4.8 2.7l-2.2-1.8H8.9l-2.2 1.8a2.9 2.9 0 0 1-4.8-2.7l.8-4.4a4.2 4.2 0 0 1 4.1-3.4z" fill="#1e1b4b" stroke="#a855f7" stroke-width="1.4" stroke-linejoin="round"/><path d="M7.5 10.2v3.6M5.7 12h3.6" stroke="#38bdf8" stroke-width="1.7" stroke-linecap="round"/><circle cx="15.8" cy="11.1" r="1.15" fill="#34d399"/><circle cx="17.8" cy="12.7" r="1.15" fill="#fb7185"/><circle cx="15.8" cy="13.9" r="1.05" fill="#fbbf24"/></svg>`,
    },
    energy: {
      rgb: '163, 230, 53',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><circle cx="12" cy="12" r="9" fill="#064e3b" stroke="#4ade80" stroke-width="1.4"/><path d="M13.3 4.5L6.8 13h4.5l-1.1 6.5L17.2 11h-4.5z" fill="#facc15" stroke="#f59e0b" stroke-width="0.6" stroke-linejoin="round"/></svg>`,
    },
    history: {
      rgb: '96, 165, 250',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><rect x="3" y="4" width="18" height="16" rx="2.5" fill="#1e293b" stroke="#60a5fa" stroke-width="1.2"/><polyline points="5.5,15.5 9.5,11 13,13.5 18.5,7.5" fill="none" stroke="#34d399" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="9.5" cy="11" r="1.5" fill="#38bdf8"/><circle cx="13" cy="13.5" r="1.5" fill="#fbbf24"/><circle cx="18.5" cy="7.5" r="1.6" fill="#f472b6"/></svg>`,
    },
    activity: {
      rgb: '168, 85, 247',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><rect x="3" y="4" width="18" height="16" rx="3" fill="#1e1b4b" stroke="#a855f7" stroke-width="1.2"/><polyline points="4.5,12.5 8,12.5 10.2,7.5 13.4,16.5 15.8,11 19.5,11" fill="none" stroke="#fbbf24" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="19.5" cy="11" r="1.5" fill="#f472b6"/></svg>`,
    },
    file_editor: {
      rgb: '56, 189, 248',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M5 3.5h9l5 5v12a1.5 1.5 0 0 1-1.5 1.5h-12A1.5 1.5 0 0 1 4 20.5V5A1.5 1.5 0 0 1 5.5 3.5z" fill="#1e293b" stroke="#38bdf8" stroke-width="1.3"/><path d="M14 3.5v5h5" fill="#38bdf8" opacity="0.5"/><path d="M9.2 12.2L7 14.4l2.2 2.2M14.8 12.2l2.2 2.2-2.2 2.2M12.8 11.4l-1.6 6" fill="none" stroke="#fbbf24" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    },
    matter: {
      rgb: '45, 212, 191',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><circle cx="12" cy="12" r="3.2" fill="#38bdf8"/><circle cx="12" cy="4.2" r="2.2" fill="#34d399"/><circle cx="5.2" cy="16.2" r="2.2" fill="#c084fc"/><circle cx="18.8" cy="16.2" r="2.2" fill="#fb923c"/><line x1="12" y1="6.4" x2="12" y2="8.8" stroke="#94a3b8" stroke-width="1.6"/><line x1="7.2" y1="15" x2="9.3" y2="13.7" stroke="#94a3b8" stroke-width="1.6"/><line x1="16.8" y1="15" x2="14.7" y2="13.7" stroke="#94a3b8" stroke-width="1.6"/></svg>`,
    },
    media: {
      rgb: '232, 121, 249',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><rect x="3" y="4.5" width="18" height="15" rx="3" fill="#a855f7"/><path d="M3 7.5A3 3 0 0 1 6 4.5h12a3 3 0 0 1 3 3V9H3V7.5z" fill="#f43f5e"/><polygon points="10,11 16.2,14.2 10,17.4" fill="#fef08a"/></svg>`,
    },
    todo: {
      rgb: '74, 222, 128',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><rect x="4" y="4" width="16" height="17" rx="2.5" fill="#1e293b" stroke="#4ade80" stroke-width="1.3"/><rect x="8.5" y="2.2" width="7" height="3.2" rx="1.2" fill="#f59e0b"/><path d="M7.5 10.5l1.5 1.5 3-3" fill="none" stroke="#4ade80" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><line x1="13.5" y1="10.5" x2="17" y2="10.5" stroke="#94a3b8" stroke-width="1.6" stroke-linecap="round"/><path d="M7.5 15.5l1.5 1.5 3-3" fill="none" stroke="#38bdf8" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><line x1="13.5" y1="15.5" x2="17" y2="15.5" stroke="#94a3b8" stroke-width="1.6" stroke-linecap="round"/></svg>`,
    },
    devtools: {
      rgb: '245, 158, 11',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M14.7 6.3a4 4 0 0 0 5 5l-7.2 7.2a1.8 1.8 0 0 1-2.5-2.5l7.2-7.2" fill="none" stroke="#38bdf8" stroke-width="2.1" stroke-linecap="round"/><path d="M5 6.5l3.5-2.2 3.2 3.2-1.8 1.8 8.2 8.2-2.2 2.2-8.2-8.2-1.7 1.7-2.6-2.6z" fill="#f59e0b"/></svg>`,
    },
    settings: {
      rgb: '148, 163, 184',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M12 2.8l1.6 2.1 2.6-.4.7 2.5 2.4 1.1-.6 2.6 1.5 2.1-1.5 2.1.6 2.6-2.4 1.1-.7 2.5-2.6-.4L12 21.2l-1.6-2.1-2.6.4-.7-2.5-2.4-1.1.6-2.6-1.5-2.1 1.5-2.1-.6-2.6 2.4-1.1.7-2.5 2.6.4z" fill="#94a3b8" stroke="#e2e8f0" stroke-width="0.7"/><circle cx="12" cy="12" r="4.2" fill="#0f172a"/><circle cx="12" cy="12" r="2.4" fill="#38bdf8"/></svg>`,
    },
    notifications: {
      rgb: '251, 191, 36',
      svg: `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M12 3.5a5.5 5.5 0 0 0-5.5 5.5v3.8L4.8 15.5c-.4.7.1 1.5.9 1.5h12.6c.8 0 1.3-.8.9-1.5l-1.7-2.7V9A5.5 5.5 0 0 0 12 3.5z" fill="#fbbf24"/><path d="M9.8 18a2.4 2.4 0 0 0 4.4 0z" fill="#f59e0b"/><circle cx="17.2" cy="6.2" r="2.4" fill="#ef4444" stroke="#ffffff" stroke-width="0.9"/></svg>`,
    },
  };

  const PAGE_TITLE_ICON_CSS = `
    .ha-page-title-icon {
      display: inline-flex !important;
      align-items: center !important;
      justify-content: center !important;
      width: 28px !important;
      height: 28px !important;
      border-radius: 9px !important;
      margin-right: 9px !important;
      vertical-align: -6px !important;
      background: rgba(var(--pt-ic-rgb, 56, 189, 248), 0.20) !important;
      border: 1px solid rgba(var(--pt-ic-rgb, 56, 189, 248), 0.46) !important;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.30), 0 0 12px rgba(var(--pt-ic-rgb, 56, 189, 248), 0.28) !important;
      flex-shrink: 0 !important;
      pointer-events: none !important;
    }
    .ha-page-title-icon svg {
      display: block !important;
      width: 18px !important;
      height: 18px !important;
      filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.42)) !important;
    }
  `;

  // === Panel Key Resolution & Page Title Icon Injection ===

  /** Map a panel route, display label, or MDI icon name to its canonical `PANEL_ICONS` key. */
  function resolveKeyFromTextAndHref(hrefRaw = '', txtRaw = '', iconAttr = '') {
    const href = String(hrefRaw || '').toLowerCase();
    const txt = String(txtRaw || '').trim().toLowerCase();
    const ic = String(iconAttr || '').toLowerCase();

    if (href.includes('configurator') || txt.includes('file editor')) return 'file_editor';
    if (href.includes('matter') || txt.includes('matter')) return 'matter';
    if (href.includes('/logbook') || txt.includes('activity') || txt.includes('logbook')) return 'activity';
    if (href === '/' || href === '/lovelace' || href.startsWith('/lovelace/') || href === '/home' || href.startsWith('/home/') || txt.includes('overview')) return 'overview';
    if (href === '/map' || href.startsWith('/map/') || txt.includes('3d map') || txt === 'map') return 'map';
    if (href.includes('dashboard-cameras') || txt.includes('camera')) return 'cameras';
    if (href.includes('dashboard-roku') || txt.includes('remote')) return 'remote';
    if (href.includes('dashboard-music') || txt.includes('music')) return 'music';
    if (href.includes('dashboard-cleaning') || txt.includes('clean')) return 'cleaning';
    if (href.includes('dashboard-vehicles') || txt.includes('vehicle')) return 'vehicles';
    if (href.includes('dashboard-school') || txt.includes('school')) return 'school';
    if (href.includes('dashboard-shopping') || txt.includes('shopping')) return 'shopping';
    if (href.includes('dashboard-meals') || txt === 'meals' || txt.includes('meal plan')) return 'meals';
    if (href.includes('dashboard-calendar') || href === '/calendar' || txt.includes('calendar')) return 'calendar';
    if (href.includes('dashboard-network') || txt.includes('network')) return 'network';
    if (href.includes('dashboard-security') || txt.includes('security')) return 'security';
    if (href.includes('dashboard-admin') || txt === 'admin' || txt.includes('user & access admin')) return 'admin';
    if (href.includes('dashboard-games') || txt.includes('game server') || txt === 'games') return 'games';
    if (href.includes('/energy') || txt.includes('energy')) return 'energy';
    if (href.includes('/history') || txt.includes('history')) return 'history';
    if (href.includes('/media-browser') || txt.includes('media')) return 'media';
    if (href.includes('/todo') || txt.includes('to-do') || txt.includes('todo')) return 'todo';
    if (href.includes('/developer-tools') || txt.includes('developer')) return 'devtools';
    if (href.includes('/config') || txt.includes('setting')) return 'settings';
    if (txt.includes('notif')) return 'notifications';

    if (ic.includes('view-dashboard') || ic === 'mdi:home') return 'overview';
    if (ic.includes('floor-plan') || ic.includes('tooltip-account') || ic === 'mdi:map') return 'map';
    if (ic.includes('cctv') || ic.includes('camera')) return 'cameras';
    if (ic.includes('remote')) return 'remote';
    if (ic.includes('music')) return 'music';
    if (ic.includes('robot-vacuum') || ic.includes('broom')) return 'cleaning';
    if (ic.includes('car')) return 'vehicles';
    if (ic.includes('bus-school') || ic.includes('school')) return 'school';
    if (ic.includes('cart')) return 'shopping';
    if (ic.includes('book-open') || ic.includes('silverware')) return 'meals';
    if (ic.includes('calendar')) return 'calendar';
    if (ic.includes('lan') || ic.includes('router') || ic.includes('network')) return 'network';
    if (ic.includes('shield-account')) return 'admin';
    if (ic.includes('shield')) return 'security';
    if (ic.includes('gamepad') || ic.includes('controller')) return 'games';
    if (ic.includes('lightning-bolt') || ic.includes('flash')) return 'energy';
    if (ic.includes('chart') || ic.includes('history')) return 'history';
    if (ic.includes('format-list-bulleted-type')) return 'activity';
    if (ic.includes('play-box')) return 'media';
    if (ic.includes('clipboard-list') || ic.includes('checkbox')) return 'todo';
    if (ic.includes('hammer')) return 'devtools';
    if (ic.includes('cog')) return 'settings';
    if (ic.includes('bell')) return 'notifications';
    if (ic.includes('wrench') || ic.includes('file-edit') || ic.includes('code')) return 'file_editor';
    return null;
  }

  /** Extract routing hints from any HA sidebar row variant (MD3, Lit, or legacy paper-icon-item). */
  function resolvePanelKey(el, iconAttr = '') {
    const href = el ? String(
      (el.getAttribute && (el.getAttribute('href') || el.getAttribute('data-panel') || el.getAttribute('aria-label')))
      || (typeof el.href === 'string' ? el.href : '')
      || (el.id && el.id.startsWith('sidebar-panel-') ? '/' + el.id.slice('sidebar-panel-'.length) : '')
      || (el.querySelector && el.querySelector('a') ? el.querySelector('a').getAttribute('href') : '')
      || ''
    ) : '';
    const txt = el ? String(el.textContent || '') : '';
    if (el && el.classList && el.classList.contains('notifications')) return 'notifications';
    return resolveKeyFromTextAndHref(href, txt, iconAttr);
  }

  function injectPageTitleIcon(titleEl) {
    if (!titleEl) return;
    const pKey = resolveKeyFromTextAndHref(window.location.pathname || '/', titleEl.textContent || '', '');
    const iconDef = pKey ? PANEL_ICONS[pKey] : null;
    let badge = titleEl.querySelector(':scope > .ha-page-title-icon');
    if (!iconDef) {
      if (badge) badge.remove();
      return;
    }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'ha-page-title-icon';
      badge.setAttribute('aria-hidden', 'true');
      titleEl.insertBefore(badge, titleEl.firstChild);
    }
    if (badge.dataset.ptKey !== pKey) {
      badge.dataset.ptKey = pKey;
      badge.style.setProperty('--pt-ic-rgb', iconDef.rgb);
      badge.innerHTML = iconDef.svg.replace('width="22" height="22"', 'width="18" height="18"');
    }
  }

  // === Collapsible Group State Persistence ===

  function readCollapsedState() {
    const state = {};
    for (const g of SB_GROUPS) state[g.id] = Boolean(g.defaultCollapsed);
    try {
      const raw = window.localStorage.getItem(SB_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          for (const g of SB_GROUPS) {
            if (typeof parsed[g.id] === 'boolean') state[g.id] = parsed[g.id];
          }
        }
      }
    } catch (_) {}
    return state;
  }

  function writeCollapsedState(state) {
    try {
      window.localStorage.setItem(SB_STORAGE_KEY, JSON.stringify(state));
    } catch (_) {}
  }

  // === Sidebar Shadow DOM Stylesheet Builder ===

  function buildSidebarCss(t, brandFx, isMatrixTheme) {
    return `
      @keyframes haFxSway {
        0%, 100% { transform: rotate(-7deg) translateY(0); }
        50% { transform: rotate(7deg) translateY(-1.5px); }
      }
      @keyframes haFxBob {
        0%, 100% { transform: translateY(0); }
        50% { transform: translateY(-3px); }
      }
      @keyframes haFxSpinSlow {
        from { transform: rotate(0deg); }
        to { transform: rotate(360deg); }
      }
      @keyframes haFxPulse {
        0%, 100% { transform: scale(1); filter: drop-shadow(0 0 4px ${t.accentGlow}); }
        50% { transform: scale(1.09); filter: drop-shadow(0 0 10px ${t.accentPrimary}); }
      }
      @keyframes haFxBeat {
        0%, 100% { transform: scale(1); }
        25% { transform: scale(1.16); }
        45% { transform: scale(0.98); }
        65% { transform: scale(1.12); }
      }
      @keyframes haCursorBlink {
        0%, 49% { opacity: 1; }
        50%, 100% { opacity: 0; }
      }
      :host {
        background:
          radial-gradient(circle at 12% 0%, ${t.accentGlow} 0%, transparent 48%),
          radial-gradient(circle at 88% 100%, ${t.accentGlow} 0%, transparent 55%),
          ${t.bgGradient} !important;
        border-right: 1.5px solid ${t.cardBorder} !important;
        box-shadow: 4px 0 30px rgba(0, 0, 0, 0.48), inset -1px 0 0 ${t.cardBorder} !important;
        color: #f8fafc !important;
        --sidebar-background-color: transparent !important;
        --sidebar-text-color: #f1f5f9 !important;
        --sidebar-icon-color: ${t.accentPrimary} !important;
        --sidebar-selected-text-color: #ffffff !important;
        --sidebar-selected-icon-color: #ffffff !important;
        --primary-text-color: #f8fafc !important;
        --secondary-text-color: #e2e8f0 !important;
        --disabled-text-color: #cbd5e1 !important;
        --divider-color: ${t.cardBorder} !important;
        --rgb-primary-text-color: 248, 250, 252 !important;
        --md-list-item-label-text-color: #f1f5f9 !important;
        --md-list-item-supporting-text-color: #cbd5e1 !important;
        --md-list-item-trailing-supporting-text-color: #cbd5e1 !important;
        --md-list-item-hover-label-text-color: #ffffff !important;
        --md-sys-color-on-surface: #f8fafc !important;
        --md-sys-color-on-surface-variant: #cbd5e1 !important;
        --md-sys-color-on-secondary-container: #ffffff !important;
        --md-sys-color-secondary-container: transparent !important;
      }
      .menu {
        background: ${t.headerBg} !important;
        border-bottom: 1.5px solid ${t.cardBorder} !important;
        box-shadow: 0 4px 18px rgba(0, 0, 0, 0.3) !important;
        position: relative !important;
        overflow: hidden !important;
        flex-shrink: 0 !important;
      }
      .menu::after {
        content: "" !important;
        position: absolute !important;
        left: 0 !important;
        right: 0 !important;
        bottom: -1px !important;
        height: 2px !important;
        background: linear-gradient(90deg, transparent, ${t.accentPrimary}, ${t.accentSecondary}, transparent) !important;
        opacity: 0.92 !important;
        pointer-events: none !important;
        z-index: 3 !important;
      }
      .ha-brand-fx-bg {
        position: absolute !important;
        inset: 0 !important;
        pointer-events: none !important;
        z-index: 0 !important;
        opacity: 0.92 !important;
        overflow: hidden !important;
      }
      .menu .title {
        position: relative !important;
        z-index: 2 !important;
        display: inline-flex !important;
        align-items: center !important;
        gap: 7px !important;
        color: ${isMatrixTheme ? '#86efac' : '#ffffff'} !important;
        font-family: ${isMatrixTheme ? "'SF Mono', 'JetBrains Mono', Consolas, monospace" : 'inherit'} !important;
        font-weight: 800 !important;
        letter-spacing: ${isMatrixTheme ? '0.02em' : '-0.01em'} !important;
        text-shadow: ${isMatrixTheme ? '0 0 10px rgba(0, 255, 65, 0.85), 0 0 22px rgba(0, 255, 65, 0.45)' : `0 0 14px ${t.accentGlow}`} !important;
      }
      .ha-brand-fx-emblem {
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        width: 24px !important;
        height: 24px !important;
        flex-shrink: 0 !important;
        animation: ${brandFx.anim} !important;
        filter: drop-shadow(0 0 6px ${t.accentGlow}) !important;
        pointer-events: none !important;
      }
      .ha-brand-fx-emblem-right {
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        width: 24px !important;
        height: 24px !important;
        flex-shrink: 0 !important;
        animation: ${brandFx.rightAnim || brandFx.anim} !important;
        filter: drop-shadow(0 0 6px ${t.accentGlow}) !important;
        pointer-events: none !important;
      }
      .ha-brand-fx-cursor {
        display: inline-block !important;
        color: #00ff41 !important;
        font-weight: 900 !important;
        margin-left: 1px !important;
        animation: haCursorBlink 0.95s steps(1, end) infinite !important;
        text-shadow: 0 0 10px #00ff41 !important;
      }
      .menu ha-icon-button {
        position: relative !important;
        z-index: 2 !important;
        color: ${t.accentPrimary} !important;
      }
      .panels-list {
        flex: 1 1 0% !important;
        min-height: 0 !important;
        overflow: hidden !important;
      }
      .wrapper {
        flex: 1 1 0% !important;
        min-height: 0 !important;
        overflow: hidden !important;
      }
      ha-list-nav {
        background: transparent !important;
        padding: 0 !important;
        --scrollbar-thumb-color: ${t.cardBorder} !important;
      }
      ha-list-nav.before-spacer {
        flex: 1 1 auto !important;
        min-height: 0 !important;
        overflow-y: auto !important;
        overflow-x: hidden !important;
        -webkit-overflow-scrolling: touch !important;
        overscroll-behavior-y: contain !important;
      }
      ha-list-nav.after-spacer {
        flex-shrink: 0 !important;
      }
      slot[name="main-navigation"] {
        display: contents !important;
      }
      ha-md-list, paper-listbox {
        background: transparent !important;
        padding: 6px 8px !important;
        scrollbar-width: thin !important;
        scrollbar-color: ${t.cardBorder} transparent !important;
      }
      ha-list-nav.ha-scrollbar, .ha-scrollbar {
        scrollbar-width: thin !important;
        scrollbar-color: ${t.cardBorder} transparent !important;
      }
      :host(:not([expanded])) ha-list-nav,
      :host(:not([expanded])) .ha-scrollbar {
        scrollbar-width: none !important;
      }
      :host(:not([expanded])) ha-list-nav::-webkit-scrollbar,
      :host(:not([expanded])) .ha-scrollbar::-webkit-scrollbar {
        width: 0 !important;
        display: none !important;
      }
      ha-md-list[data-hub-sb-grouped="1"],
      paper-listbox[data-hub-sb-grouped="1"] {
        display: flex !important;
        flex-direction: column !important;
      }
      ha-md-list::-webkit-scrollbar,
      paper-listbox::-webkit-scrollbar,
      ha-list-nav::-webkit-scrollbar,
      .ha-scrollbar::-webkit-scrollbar {
        width: 4px !important;
      }
      ha-md-list::-webkit-scrollbar-track,
      paper-listbox::-webkit-scrollbar-track,
      ha-list-nav::-webkit-scrollbar-track,
      .ha-scrollbar::-webkit-scrollbar-track {
        background: transparent !important;
      }
      ha-md-list::-webkit-scrollbar-thumb,
      paper-listbox::-webkit-scrollbar-thumb,
      ha-list-nav::-webkit-scrollbar-thumb,
      .ha-scrollbar::-webkit-scrollbar-thumb {
        background: ${t.cardBorder} !important;
        border-radius: 999px !important;
      }
      ha-md-list:hover::-webkit-scrollbar-thumb,
      paper-listbox:hover::-webkit-scrollbar-thumb,
      ha-list-nav:hover::-webkit-scrollbar-thumb,
      .ha-scrollbar:hover::-webkit-scrollbar-thumb {
        background: ${t.accentPrimary} !important;
      }
      .divider {
        height: 1px !important;
        margin: 6px 10px !important;
        background: linear-gradient(90deg, transparent, ${t.cardBorder}, transparent) !important;
        border: none !important;
      }
      ha-list-item-button {
        border-radius: 12px !important;
        --ha-row-item-min-height: 38px !important;
        transition: background 0.16s ease, box-shadow 0.16s ease, width var(--ha-animation-duration-normal, 180ms) ease !important;
        color: #f1f5f9 !important;
      }
      ha-md-list-item, ha-item, a[role="option"], a.item, paper-icon-item {
        border-radius: 12px !important;
        margin: 1.5px 0 !important;
        min-height: 38px !important;
        --md-list-item-one-line-container-height: 38px !important;
        --md-list-item-top-space: 4px !important;
        --md-list-item-bottom-space: 4px !important;
        transition: background 0.16s ease, box-shadow 0.16s ease, transform 0.14s ease !important;
        color: #f1f5f9 !important;
      }
      [data-hub-sb-collapsed-item="1"] {
        display: none !important;
      }
      :host(:not([expanded])) [data-hub-sb-collapsed-item="1"] {
        display: block !important;
      }
      .hub-sb-group-hdr {
        appearance: none !important;
        -webkit-appearance: none !important;
        border: none !important;
        background: transparent !important;
        width: calc(var(--ha-sidebar-expanded-item-width, 248px) - 8px) !important;
        max-width: calc(100% - 12px) !important;
        box-sizing: border-box !important;
        flex-shrink: 0 !important;
        display: flex !important;
        align-items: center !important;
        gap: 7px !important;
        padding: 5px 8px 4px 10px !important;
        margin: 8px 6px 3px 6px !important;
        cursor: pointer !important;
        user-select: none !important;
        -webkit-user-select: none !important;
        color: rgba(248, 250, 252, 0.72) !important;
        font-family: inherit !important;
        font-size: 10.5px !important;
        font-weight: 800 !important;
        letter-spacing: 0.11em !important;
        text-transform: uppercase !important;
        line-height: 1.2 !important;
        border-radius: 9px !important;
        transition: color 0.16s ease, background 0.16s ease, box-shadow 0.16s ease !important;
      }
      :host([narrow][expanded]) .hub-sb-group-hdr {
        width: calc(240px - var(--safe-area-inset-left, 0px) - 8px) !important;
      }
      .hub-sb-group-hdr[data-first-group="1"] {
        margin-top: 2px !important;
      }
      .hub-sb-group-hdr:hover {
        color: #ffffff !important;
        background: rgba(255, 255, 255, 0.06) !important;
      }
      .hub-sb-group-hdr:focus-visible {
        outline: 1.5px solid ${t.accentPrimary} !important;
        outline-offset: -1px !important;
      }
      .hub-sb-group-label {
        white-space: nowrap !important;
        overflow: hidden !important;
        text-overflow: ellipsis !important;
        color: inherit !important;
      }
      .hub-sb-group-hdr[aria-expanded="false"] {
        background: rgba(255, 255, 255, 0.04) !important;
        box-shadow: inset 0 0 0 1px ${t.cardBorder} !important;
        padding: 6px 8px 6px 10px !important;
        margin: 6px 6px 4px 6px !important;
        color: rgba(248, 250, 252, 0.88) !important;
      }
      .hub-sb-group-hdr[data-has-active="1"][aria-expanded="false"] {
        box-shadow: inset 2.5px 0 0 ${t.accentPrimary}, inset 0 0 0 1px ${t.cardBorder} !important;
      }
      .hub-sb-group-hdr[data-has-active="1"][aria-expanded="false"] .hub-sb-group-label {
        color: ${t.accentPrimary} !important;
      }
      .hub-sb-group-line {
        flex: 1 1 auto !important;
        height: 1px !important;
        min-width: 10px !important;
        background: linear-gradient(90deg, ${t.cardBorder}, transparent) !important;
        opacity: 0.85 !important;
      }
      .hub-sb-group-count {
        display: none !important;
        align-items: center !important;
        justify-content: center !important;
        min-width: 17px !important;
        height: 16px !important;
        padding: 0 5px !important;
        border-radius: 999px !important;
        background: ${t.cardBg} !important;
        border: 1px solid ${t.cardBorder} !important;
        color: ${t.accentPrimary} !important;
        font-size: 9.5px !important;
        font-weight: 800 !important;
        letter-spacing: 0 !important;
      }
      .hub-sb-group-hdr[aria-expanded="false"] .hub-sb-group-count {
        display: inline-flex !important;
      }
      .hub-sb-group-chev {
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        width: 14px !important;
        height: 14px !important;
        flex-shrink: 0 !important;
        color: ${t.accentPrimary} !important;
        opacity: 0.82 !important;
        transition: transform 0.18s ease, opacity 0.16s ease !important;
      }
      .hub-sb-group-hdr:hover .hub-sb-group-chev {
        opacity: 1 !important;
      }
      .hub-sb-group-hdr[aria-expanded="false"] .hub-sb-group-chev {
        transform: rotate(-90deg) !important;
      }
      :host(:not([expanded])) .hub-sb-group-hdr,
      [data-hub-sb-rail="1"] .hub-sb-group-hdr {
        padding: 0 !important;
        margin: 7px auto !important;
        width: 30px !important;
        max-width: 30px !important;
        height: 1px !important;
        min-height: 1px !important;
        background: linear-gradient(90deg, transparent, ${t.cardBorder}, transparent) !important;
        box-shadow: none !important;
        pointer-events: none !important;
        border-radius: 999px !important;
        overflow: hidden !important;
      }
      :host(:not([expanded])) .hub-sb-group-hdr[data-first-group="1"],
      [data-hub-sb-rail="1"] .hub-sb-group-hdr[data-first-group="1"] {
        display: none !important;
      }
      :host(:not([expanded])) .hub-sb-group-hdr > *,
      [data-hub-sb-rail="1"] .hub-sb-group-hdr > * {
        display: none !important;
      }
      ha-list-item-button:hover, ha-md-list-item:hover, a[role="option"]:hover, a:hover ha-item, a:hover paper-icon-item {
        background: linear-gradient(90deg, ${t.cardBg}, rgba(255, 255, 255, 0.06)) !important;
        box-shadow: inset 0 0 0 1px ${t.cardBorder} !important;
      }
      ha-icon[data-sb-fc], ha-svg-icon[data-sb-fc] {
        width: 30px !important;
        height: 30px !important;
        border-radius: 9px !important;
        background: rgba(var(--sb-ic-rgb, 56, 189, 248), 0.17) !important;
        border: 1px solid rgba(var(--sb-ic-rgb, 56, 189, 248), 0.36) !important;
        box-shadow: 0 2px 10px rgba(0, 0, 0, 0.25), 0 0 10px rgba(var(--sb-ic-rgb, 56, 189, 248), 0.22) !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        flex-shrink: 0 !important;
        transition: transform 0.16s ease, box-shadow 0.16s ease, background 0.16s ease !important;
      }
      ha-md-list-item:hover ha-icon[data-sb-fc],
      ha-md-list-item:hover ha-svg-icon[data-sb-fc],
      a:hover ha-icon[data-sb-fc],
      a:hover ha-svg-icon[data-sb-fc] {
        transform: scale(1.08) !important;
        background: rgba(var(--sb-ic-rgb, 56, 189, 248), 0.26) !important;
        box-shadow: 0 0 14px rgba(var(--sb-ic-rgb, 56, 189, 248), 0.44) !important;
      }
      ha-list-item-button.selected,
      ha-md-list-item[selected],
      ha-md-list-item.selected,
      a[aria-selected="true"],
      a.iron-selected,
      a.selected,
      paper-icon-item.iron-selected {
        background: linear-gradient(90deg, ${t.cardBg} 0%, rgba(var(--sb-ic-rgb, 56, 189, 248), 0.22) 100%) !important;
        box-shadow: inset 3.5px 0 0 ${t.accentPrimary}, inset 0 0 0 1px ${t.cardBorder}, 0 4px 16px ${t.accentGlow} !important;
        border-radius: 12px !important;
        color: #ffffff !important;
        font-weight: 800 !important;
        --sidebar-selected-text-color: #ffffff !important;
        --md-list-item-label-text-color: #ffffff !important;
      }
      ha-list-item-button.selected::before {
        background-color: transparent !important;
      }
      ha-list-item-button.selected ha-icon[data-sb-fc],
      ha-list-item-button.selected ha-svg-icon[data-sb-fc],
      ha-md-list-item[selected] ha-icon[data-sb-fc],
      ha-md-list-item.selected ha-icon[data-sb-fc],
      a[aria-selected="true"] ha-icon[data-sb-fc],
      a.iron-selected ha-icon[data-sb-fc],
      a.selected ha-icon[data-sb-fc],
      ha-md-list-item[selected] ha-svg-icon[data-sb-fc],
      ha-md-list-item.selected ha-svg-icon[data-sb-fc],
      a[aria-selected="true"] ha-svg-icon[data-sb-fc],
      a.iron-selected ha-svg-icon[data-sb-fc],
      a.selected ha-svg-icon[data-sb-fc] {
        background: rgba(var(--sb-ic-rgb, 56, 189, 248), 0.3) !important;
        border-color: ${t.accentPrimary} !important;
        box-shadow: 0 0 14px ${t.accentGlow} !important;
        transform: scale(1.04) !important;
      }
      a[aria-selected="true"]::before, paper-icon-item.iron-selected::before {
        background-color: transparent !important;
      }
      .item-text, .itemText, .title, .profile, .notifications, .configuration {
        color: #f8fafc !important;
      }
      .notification-badge, .badge {
        background: ${t.accentGradient} !important;
        color: #ffffff !important;
        box-shadow: 0 0 10px ${t.accentGlow} !important;
        font-weight: 800 !important;
      }
    `;
  }

  // === Icon Injection & Animated Brand Emblem Helpers ===

  /**
   * Inject a multi-tone SVG inside `ha-svg-icon`'s shadowRoot while hiding the native
   * monochrome `<svg>` via CSS so HA's Lit updates never clash with our replacement node.
   */
  function injectFullColorIntoIcon(iconEl, pKey, iconDef) {
    iconEl.style.removeProperty('display');
    if (iconEl.getAttribute('data-sb-fc') !== pKey) {
      iconEl.setAttribute('data-sb-fc', pKey);
    }
    if (iconEl.style.getPropertyValue('--sb-ic-rgb') !== iconDef.rgb) {
      iconEl.style.setProperty('--sb-ic-rgb', iconDef.rgb);
    }
    const targetSvgHost = (iconEl.tagName === 'HA-ICON' && iconEl.shadowRoot)
      ? (iconEl.shadowRoot.querySelector('ha-svg-icon') || iconEl)
      : iconEl;
    const sr = targetSvgHost && targetSvgHost.shadowRoot;
    if (!sr) return;
    let st = sr.getElementById('ha-sb-fc-css');
    if (!st) {
      st = document.createElement('style');
      st.id = 'ha-sb-fc-css';
      st.textContent = `
        :host { display: inline-flex !important; align-items: center !important; justify-content: center !important; }
        svg:not(.ha-sb-fc-svg) { display: none !important; }
        .ha-sb-fc-wrap { display: inline-flex !important; align-items: center !important; justify-content: center !important; width: 22px !important; height: 22px !important; }
        .ha-sb-fc-svg { display: block !important; width: 22px !important; height: 22px !important; filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.38)) !important; }
      `;
      sr.appendChild(st);
    }
    let wrap = sr.getElementById('ha-sb-fc-wrap');
    if (!wrap) {
      wrap = document.createElement('span');
      wrap.id = 'ha-sb-fc-wrap';
      wrap.className = 'ha-sb-fc-wrap';
      sr.appendChild(wrap);
    }
    if (wrap.dataset.fcKey !== pKey) {
      wrap.dataset.fcKey = pKey;
      wrap.innerHTML = iconDef.svg.replace('<svg ', '<svg class="ha-sb-fc-svg" ');
    }
  }

  function walkSidebarIcons(rootNode) {
    if (!rootNode || !rootNode.querySelectorAll) return;
    const els = rootNode.querySelectorAll('*');
    for (const el of els) {
      if (el.classList && el.classList.contains('menu')) continue;
      if (el.closest && el.closest('.menu')) continue;
      if (el.tagName === 'HA-ICON' || (el.tagName === 'HA-SVG-ICON' && (!el.getRootNode().host || el.getRootNode().host.tagName !== 'HA-ICON'))) {
        const row = (el.closest && el.closest('a, ha-md-list-item, ha-list-item, ha-item, paper-icon-item, [role="option"], .notifications, .configuration, .profile'))
          || el.parentElement;
        const pKey = resolvePanelKey(row, el.getAttribute('icon') || '')
          || (row && row.parentElement ? resolvePanelKey(row.parentElement, '') : null);
        const iconDef = pKey ? PANEL_ICONS[pKey] : null;
        if (iconDef) {
          if (row && row.style && row.style.getPropertyValue('--sb-ic-rgb') !== iconDef.rgb) {
            row.style.setProperty('--sb-ic-rgb', iconDef.rgb);
          }
          injectFullColorIntoIcon(el, pKey, iconDef);
        }
        continue;
      }
      if (el.shadowRoot && el.tagName !== 'HA-ICON' && el.tagName !== 'HA-SVG-ICON') {
        walkSidebarIcons(el.shadowRoot);
      }
    }
  }

  function applyBrandEmblem(sbRoot, t, brandFx, isMatrixTheme) {
    const menuBar = sbRoot.querySelector('.menu');
    if (!menuBar) return;

    let fxBg = menuBar.querySelector(':scope > .ha-brand-fx-bg');
    if (!fxBg) {
      fxBg = document.createElement('div');
      fxBg.className = 'ha-brand-fx-bg';
      fxBg.setAttribute('aria-hidden', 'true');
      menuBar.insertBefore(fxBg, menuBar.firstChild);
    }
    if (fxBg.dataset.fxTheme !== t.id) {
      fxBg.dataset.fxTheme = t.id;
      fxBg.innerHTML = brandFx.bgSvg || '';
    }

    const sbTitle = menuBar.querySelector('.title');
    if (!sbTitle) return;

    let emb = sbTitle.querySelector(':scope > .ha-brand-fx-emblem');
    if (!emb) {
      emb = document.createElement('span');
      emb.className = 'ha-brand-fx-emblem';
      emb.setAttribute('aria-hidden', 'true');
      sbTitle.insertBefore(emb, sbTitle.firstChild);
    }
    if (emb.dataset.fxTheme !== t.id) {
      emb.dataset.fxTheme = t.id;
      emb.innerHTML = brandFx.svg || '';
    }

    let embR = sbTitle.querySelector(':scope > .ha-brand-fx-emblem-right');
    if (brandFx.rightSvg) {
      if (!embR) {
        embR = document.createElement('span');
        embR.className = 'ha-brand-fx-emblem-right';
        embR.setAttribute('aria-hidden', 'true');
        sbTitle.appendChild(embR);
      }
      if (embR.dataset.fxTheme !== t.id) {
        embR.dataset.fxTheme = t.id;
        embR.innerHTML = brandFx.rightSvg;
      }
    } else if (embR) {
      embR.remove();
    }

    let curSpan = sbTitle.querySelector(':scope > .ha-brand-fx-cursor');
    if (isMatrixTheme) {
      if (!curSpan) {
        curSpan = document.createElement('span');
        curSpan.className = 'ha-brand-fx-cursor';
        curSpan.setAttribute('aria-hidden', 'true');
        curSpan.textContent = '_';
        sbTitle.appendChild(curSpan);
      }
    } else if (curSpan) {
      curSpan.remove();
    }
  }

  // === Option B Collapsible Sidebar Grouping & Observers ===

  /**
   * Group sidebar rows into collapsible sections using CSS `order` without reparenting
   * HA's Lit-managed DOM nodes. Automatically steps aside in HA sidebar edit mode, renders
   * thin dividers in collapsed rail mode, and suppresses headers for restricted flat sidebars.
   */
  function applySidebarGrouping(ha, sidebar, sbRoot) {
    // Re-entrancy guard prevents MutationObserver callbacks triggered by our own attribute writes from looping
    if (!sbRoot || sbRoot.__hubSbGroupingBusy) return;
    sbRoot.__hubSbGroupingBusy = true;
    try {
      const liveHass = ha && ha.hass;
      const sortableEl = sbRoot.querySelector('ha-sortable');
      const isEditMode = Boolean(
        sidebar.editMode === true
        || sidebar._editMode === true
        || (sortableEl && sortableEl.disabled === false)
      );
      const isFlatSidebar = Boolean(
        window.HubAccess && (
          typeof window.HubAccess.usesFlatSidebar === 'function'
            ? window.HubAccess.usesFlatSidebar(liveHass)
            : window.HubAccess.isRestricted(liveHass)
        )
      );

      const candidateSelectors = 'ha-list-item-button, ha-md-list-item, ha-list-item, ha-item, paper-icon-item, a[href], [data-panel], [role="option"]';
      const mainNavSlot = sbRoot.querySelector('ha-list-nav.before-spacer slot[name="main-navigation"]');
      const mainNavHost = sbRoot.querySelector('ha-list-nav.before-spacer');
      const searchRoot = mainNavSlot || mainNavHost || sbRoot;
      const allRows = Array.from(searchRoot.querySelectorAll(candidateSelectors));
      const parentBuckets = new Map();

      for (const row of allRows) {
        if (row.classList && (
          row.classList.contains('menu')
          || row.classList.contains('notifications')
          || row.classList.contains('configuration')
          || row.classList.contains('profile')
          || row.classList.contains('user')
          || row.classList.contains('hub-sb-group-hdr')
        )) continue;
        if (row.closest && row.closest('.menu, .bottom, .footer, .after-spacer, .notifications, .configuration, .profile')) continue;
        if (row.parentElement && row.parentElement.matches && row.parentElement.matches(candidateSelectors)) {
          continue;
        }
        const href = String(
          (row.getAttribute && (row.getAttribute('href') || row.getAttribute('data-panel')))
          || (typeof row.href === 'string' ? row.href : '')
          || (row.id && row.id.startsWith('sidebar-panel-') ? '/' + row.id.slice('sidebar-panel-'.length) : '')
          || (row.querySelector && row.querySelector('a[href]') ? row.querySelector('a[href]').getAttribute('href') : '')
          || ''
        ).toLowerCase();
        if (href === '/config' || href.startsWith('/config/') || href === '/profile' || href.startsWith('/profile/')) continue;
        if (row.querySelector && row.querySelector('ha-user-badge')) continue;

        const iconEl = row.querySelector ? row.querySelector('ha-icon, ha-svg-icon') : null;
        const pKey = resolvePanelKey(row, iconEl ? (iconEl.getAttribute('icon') || '') : '');
        if (pKey === 'settings' || pKey === 'notifications') continue;

        const parent = row.parentElement;
        if (!parent) continue;
        if (!parentBuckets.has(parent)) parentBuckets.set(parent, []);
        parentBuckets.get(parent).push({ row, pKey: pKey || '' });
      }

      let listEl = null;
      let navEntries = [];
      for (const [parent, entries] of parentBuckets.entries()) {
        if (entries.length > navEntries.length) {
          listEl = parent;
          navEntries = entries;
        }
      }

      if (!listEl || !navEntries.length) return;

      const flexHost = (listEl.tagName === 'SLOT' && listEl.parentElement) ? listEl.parentElement : listEl;
      if (flexHost && flexHost.shadowRoot) {
        let flexSt = flexHost.shadowRoot.getElementById('hub-sb-flex-list-css');
        if (!flexSt) {
          flexSt = document.createElement('style');
          flexSt.id = 'hub-sb-flex-list-css';
          flexHost.shadowRoot.appendChild(flexSt);
        }
        const flexCss = `
          nav, [part="nav"] {
            display: block !important;
            min-height: 0 !important;
          }
          .base, ul, .list, [role="list"], .mdc-list, .items {
            display: flex !important;
            flex-direction: column !important;
            padding: 0 !important;
            overflow-x: clip !important;
            overflow-y: visible !important;
          }
          :host([data-hub-sb-rail="1"]) .base,
          :host([data-hub-sb-rail="1"]) .ha-scrollbar {
            scrollbar-width: none !important;
          }
          :host([data-hub-sb-rail="1"]) .base::-webkit-scrollbar,
          :host([data-hub-sb-rail="1"]) .ha-scrollbar::-webkit-scrollbar {
            width: 0 !important;
            display: none !important;
          }
          .base::-webkit-scrollbar {
            width: 4px !important;
          }
          .base::-webkit-scrollbar-thumb {
            border-radius: 999px !important;
          }
        `;
        if (flexSt.textContent !== flexCss) flexSt.textContent = flexCss;
      }

      if (isEditMode) {
        listEl.removeAttribute('data-hub-sb-grouped');
        listEl.removeAttribute('data-hub-sb-rail');
        if (flexHost) {
          flexHost.removeAttribute('data-hub-sb-grouped');
          flexHost.removeAttribute('data-hub-sb-rail');
        }
        listEl.querySelectorAll(':scope > .hub-sb-group-hdr').forEach((h) => h.remove());
        for (const { row } of navEntries) {
          row.style.removeProperty('order');
          row.removeAttribute('data-hub-sb-group');
          row.removeAttribute('data-hub-sb-collapsed-item');
        }
        return;
      }

      if (listEl.getAttribute('data-hub-sb-grouped') !== '1') {
        listEl.setAttribute('data-hub-sb-grouped', '1');
      }
      if (flexHost && flexHost.getAttribute('data-hub-sb-grouped') !== '1') {
        flexHost.setAttribute('data-hub-sb-grouped', '1');
      }

      const sbRect = sidebar.getBoundingClientRect ? sidebar.getBoundingClientRect() : { width: 0 };
      const isRail = !sidebar.hasAttribute('expanded') && (!sidebar.alwaysExpand) && (sbRect.width === 0 || sbRect.width <= 104);
      if (isRail) {
        if (listEl.getAttribute('data-hub-sb-rail') !== '1') listEl.setAttribute('data-hub-sb-rail', '1');
        if (flexHost && flexHost.getAttribute('data-hub-sb-rail') !== '1') flexHost.setAttribute('data-hub-sb-rail', '1');
      } else {
        if (listEl.hasAttribute('data-hub-sb-rail')) listEl.removeAttribute('data-hub-sb-rail');
        if (flexHost && flexHost.hasAttribute('data-hub-sb-rail')) flexHost.removeAttribute('data-hub-sb-rail');
      }

      for (const child of Array.from(listEl.children)) {
        if (child.classList && child.classList.contains('spacer')) {
          child.style.setProperty('order', '890');
        } else if (child.classList && (
          child.classList.contains('divider')
          || child.classList.contains('configuration')
          || child.classList.contains('notifications')
          || child.classList.contains('profile')
        )) {
          child.style.setProperty('order', '900');
        }
      }

      const collapsedState = readCollapsedState();
      const groupStats = {};
      for (const g of SB_GROUPS) {
        groupStats[g.id] = { count: 0, hasActive: false };
      }

      let unknownIdx = 0;
      for (const { row, pKey } of navEntries) {
        let matchedGroup = SB_GROUPS[SB_GROUPS.length - 1];
        let itemOrder = 390 + (unknownIdx++);
        for (const g of SB_GROUPS) {
          const idx = g.keys.indexOf(pKey);
          if (idx !== -1) {
            matchedGroup = g;
            itemOrder = g.order + 10 + (idx * 10);
            break;
          }
        }

        const isAccessHidden = row.getAttribute('data-hub-access-hidden') === '1';
        if (row.getAttribute('data-hub-sb-group') !== matchedGroup.id) {
          row.setAttribute('data-hub-sb-group', matchedGroup.id);
        }
        if (row.style.order !== String(itemOrder)) {
          row.style.setProperty('order', String(itemOrder));
        }

        if (!isAccessHidden) {
          groupStats[matchedGroup.id].count += 1;
          const isActive = Boolean(
            row.hasAttribute('selected')
            || row.classList.contains('selected')
            || row.classList.contains('iron-selected')
            || row.getAttribute('aria-selected') === 'true'
            || (row.querySelector && row.querySelector('a[aria-selected="true"], .iron-selected'))
          );
          if (isActive) {
            groupStats[matchedGroup.id].hasActive = true;
          }
        }

        const shouldCollapseRow = !isFlatSidebar && !isAccessHidden && !isRail && Boolean(collapsedState[matchedGroup.id]);
        if (shouldCollapseRow) {
          if (row.getAttribute('data-hub-sb-collapsed-item') !== '1') {
            row.setAttribute('data-hub-sb-collapsed-item', '1');
          }
        } else if (row.hasAttribute('data-hub-sb-collapsed-item')) {
          row.removeAttribute('data-hub-sb-collapsed-item');
        }
      }

      if (isFlatSidebar) {
        listEl.querySelectorAll(':scope > .hub-sb-group-hdr').forEach((h) => h.remove());
        return;
      }

      let seenFirstVisible = false;
      for (const g of SB_GROUPS) {
        const stats = groupStats[g.id];
        let hdr = listEl.querySelector(`:scope > .hub-sb-group-hdr[data-hub-sb-hdr="${g.id}"]`);
        if (stats.count <= 0) {
          if (hdr) hdr.remove();
          continue;
        }
        if (!hdr) {
          hdr = document.createElement('button');
          hdr.type = 'button';
          hdr.className = 'hub-sb-group-hdr';
          hdr.setAttribute('data-hub-sb-hdr', g.id);
          hdr.innerHTML = `
            <span class="hub-sb-group-label"></span>
            <span class="hub-sb-group-line" aria-hidden="true"></span>
            <span class="hub-sb-group-count" aria-hidden="true"></span>
            <span class="hub-sb-group-chev" aria-hidden="true">
              <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M4 6l4 4 4-4"/>
              </svg>
            </span>
          `;
          hdr.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const cur = readCollapsedState();
            cur[g.id] = !cur[g.id];
            writeCollapsedState(cur);
            if (typeof sbRoot.__hubApplySidebarGrouping === 'function') {
              sbRoot.__hubApplySidebarGrouping();
            }
          });
          listEl.appendChild(hdr);
        }

        const isCollapsed = Boolean(collapsedState[g.id]);
        const orderStr = String(g.order);
        if (hdr.style.order !== orderStr) hdr.style.setProperty('order', orderStr);
        const expandedStr = isCollapsed ? 'false' : 'true';
        if (hdr.getAttribute('aria-expanded') !== expandedStr) hdr.setAttribute('aria-expanded', expandedStr);
        const titleStr = `${isCollapsed ? 'Expand' : 'Collapse'} ${g.label}`;
        if (hdr.getAttribute('title') !== titleStr) hdr.setAttribute('title', titleStr);
        if (!seenFirstVisible) {
          if (hdr.getAttribute('data-first-group') !== '1') hdr.setAttribute('data-first-group', '1');
          seenFirstVisible = true;
        } else if (hdr.hasAttribute('data-first-group')) {
          hdr.removeAttribute('data-first-group');
        }
        if (stats.hasActive) {
          if (hdr.getAttribute('data-has-active') !== '1') hdr.setAttribute('data-has-active', '1');
        } else if (hdr.hasAttribute('data-has-active')) {
          hdr.removeAttribute('data-has-active');
        }
        const lblEl = hdr.querySelector('.hub-sb-group-label');
        if (lblEl && lblEl.textContent !== g.label) lblEl.textContent = g.label;
        const cntEl = hdr.querySelector('.hub-sb-group-count');
        if (cntEl && cntEl.textContent !== String(stats.count)) cntEl.textContent = String(stats.count);
      }

      // Attach observers once to re-sync rail dividers & active-group indicators on resize or HA selection changes
      if (!sidebar.__hubSbResizeObs && typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => {
          try {
            if (typeof sbRoot.__hubApplySidebarGrouping === 'function') {
              sbRoot.__hubApplySidebarGrouping();
            }
          } catch (_) {}
        });
        ro.observe(sidebar);
        sidebar.__hubSbResizeObs = ro;
      }
      if (!listEl.__hubSbMutObs && typeof MutationObserver !== 'undefined') {
        const mo = new MutationObserver(() => {
          try {
            if (typeof sbRoot.__hubApplySidebarGrouping === 'function') {
              sbRoot.__hubApplySidebarGrouping();
            }
          } catch (_) {}
        });
        mo.observe(listEl, { childList: true, attributes: true, subtree: true, attributeFilter: ['selected', 'class', 'aria-selected'] });
        listEl.__hubSbMutObs = mo;
      }
    } finally {
      sbRoot.__hubSbGroupingBusy = false;
    }
  }

  // === Child Shadow Item Overrides & Theme Application ===

  /** Inject dark-surface text tokens and flex list layout inside nested sidebar shadow roots. */
  function applyChildShadowItemCss(sbRoot) {
    const sbItems = sbRoot.querySelectorAll('*');
    for (const item of sbItems) {
      if (item.shadowRoot && item.tagName !== 'HA-ICON' && item.tagName !== 'HA-SVG-ICON') {
        let itemSt = item.shadowRoot.getElementById('ha-seasonal-sb-item-css');
        if (!itemSt) {
          itemSt = document.createElement('style');
          itemSt.id = 'ha-seasonal-sb-item-css';
          item.shadowRoot.appendChild(itemSt);
        }
        const extraListCss = item.tagName === 'HA-MD-LIST'
          ? `
            :host([data-hub-sb-grouped="1"]) ul,
            :host([data-hub-sb-grouped="1"]) .list,
            :host([data-hub-sb-grouped="1"]) [role="list"],
            :host([data-hub-sb-grouped="1"]) .mdc-list {
              display: flex !important;
              flex-direction: column !important;
            }
          `
          : (item.tagName === 'HA-MD-LIST-ITEM'
            ? `
              :host, md-item, .list-item, .item {
                min-height: 40px !important;
                --md-list-item-one-line-container-height: 40px !important;
                --md-list-item-top-space: 4px !important;
                --md-list-item-bottom-space: 4px !important;
              }
            `
            : '');
        const itemCss = `
          :host, md-item, .container, .label, .headline, .supporting-text, a, button {
            color: #f8fafc !important;
            --primary-text-color: #f8fafc !important;
            --sidebar-text-color: #f8fafc !important;
            --md-list-item-label-text-color: #f8fafc !important;
            --md-sys-color-on-surface: #f8fafc !important;
            --md-sys-color-on-surface-variant: #cbd5e1 !important;
          }
          ${extraListCss}
        `;
        if (itemSt.textContent !== itemCss) {
          itemSt.textContent = itemCss;
        }
      }
    }
  }

  let currentSnapshot = null;

  function resolveSnapshot(snap) {
    if (snap && snap.theme) return snap;
    if (currentSnapshot && currentSnapshot.theme) return currentSnapshot;
    if (window.HubTheme && typeof window.HubTheme.getSnapshot === 'function') {
      return window.HubTheme.getSnapshot();
    }
    return null;
  }

  /** Apply active theme CSS, brand emblems, full-color icons, access filtering, and section grouping to `ha-sidebar`. */
  function applyTheme(snapshot = null) {
    const snap = resolveSnapshot(snapshot);
    if (!snap || !snap.theme) return;
    currentSnapshot = snap;

    try {
      const ha = document.querySelector('home-assistant');
      const main = ha && ha.shadowRoot && ha.shadowRoot.querySelector('home-assistant-main');
      const drawer = main && main.shadowRoot && main.shadowRoot.querySelector('ha-drawer');
      if (drawer && drawer.shadowRoot) {
        let drStyle = drawer.shadowRoot.getElementById('hub-drawer-scroll-css');
        if (!drStyle) {
          drStyle = document.createElement('style');
          drStyle.id = 'hub-drawer-scroll-css';
          drawer.shadowRoot.appendChild(drStyle);
        }
        const drCss = `
          wa-drawer::part(dialog) {
            overflow: hidden !important;
          }
          wa-drawer::part(body) {
            margin: 0 !important;
            padding: 0 !important;
            height: 100% !important;
            min-height: 0 !important;
            overflow: hidden !important;
            display: flex !important;
            flex-direction: column !important;
          }
        `;
        if (drStyle.textContent !== drCss) {
          drStyle.textContent = drCss;
        }
      }
      const sidebar = main && main.shadowRoot && main.shadowRoot.querySelector('ha-sidebar');
      if (!sidebar || !sidebar.shadowRoot) return;

      const sbRoot = sidebar.shadowRoot;
      const oldBanner = sbRoot.getElementById('ha-seasonal-sb-banner');
      if (oldBanner) oldBanner.remove();

      let sbStyle = sbRoot.getElementById('ha-seasonal-sidebar-css');
      if (!sbStyle) {
        sbStyle = document.createElement('style');
        sbStyle.id = 'ha-seasonal-sidebar-css';
        sbRoot.appendChild(sbStyle);
      }

      const t = snap.theme;
      const brandFx = snap.brandFx || {};
      const isMatrixTheme = Boolean(snap.isMatrix);
      const sbCss = buildSidebarCss(t, brandFx, isMatrixTheme);
      if (sbStyle.textContent !== sbCss) {
        sbStyle.textContent = sbCss;
      }

      applyBrandEmblem(sbRoot, t, brandFx, isMatrixTheme);

      sbRoot.querySelectorAll('.ha-sb-fc-icon').forEach((oldEl) => oldEl.remove());
      walkSidebarIcons(sbRoot);

      const curHass = ha && ha.hass;
      if (window.HubAccess) {
        window.HubAccess.enforceRoute(curHass);
        window.HubAccess.applySidebarRestriction(sbRoot, curHass);
      }

      sbRoot.__hubApplySidebarGrouping = () => applySidebarGrouping(ha, sidebar, sbRoot);
      sbRoot.__hubApplySidebarGrouping();

      applyChildShadowItemCss(sbRoot);
    } catch (_) {
      // ignore transient Lit render frames
    }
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
  window.addEventListener('hub-access-change', onLocationOrResize);
  window.addEventListener('location-changed', onLocationOrResize);
  window.addEventListener('resize', onLocationOrResize, { passive: true });

  timers.push(setInterval(() => applyTheme(), 750));

  window.__hubSidebarCleanup = () => {
    if (unsubscribeTheme) {
      try { unsubscribeTheme(); } catch (_) {}
      unsubscribeTheme = null;
    }
    timers.forEach((id) => clearInterval(id));
    timers.length = 0;
    window.removeEventListener('hub-theme-ready', onThemeReady);
    window.removeEventListener('hub-theme-change', onThemeChange);
    window.removeEventListener('hub-access-change', onLocationOrResize);
    window.removeEventListener('location-changed', onLocationOrResize);
    window.removeEventListener('resize', onLocationOrResize);
  };

  window.HubSidebar = Object.freeze({
    VERSION: HUB_SIDEBAR_VER,
    GROUPS: SB_GROUPS,
    PANEL_ICONS,
    PAGE_TITLE_ICON_CSS,
    resolveKeyFromTextAndHref,
    resolvePanelKey,
    injectPageTitleIcon,
    applyTheme,
    refresh: () => applyTheme(),
  });

  bindThemeStore();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => applyTheme(), { once: true });
  } else {
    applyTheme();
  }
})();
