/**
 * Home Hub — Seasonal & Holiday Themes Configuration Engine (ha-seasonal-themes.js) v145
 *
 * Load order: Core theme store loaded after `hub-core.js` / `hub-api.js` and BEFORE
 * `hub-sidebar.js`, `hub-shell.js`, `hub-settings-ui.js`, and `hub-assist.js`.
 * Broadcasts `hub-theme-ready`, `hub-theme-change`, and `hub-resources-update` events
 * and exposes `window.HubTheme` (plus legacy `window.__haSeasonalThemeManager`).
 *
 * Single Responsibility:
 *  - Owns the 27 seasonal/holiday/fun theme definitions, categories, and animated brand FX
 *  - Resolves dynamic Auto-Holiday & special celebration dates
 *  - Persists & syncs per-user theme configuration ({ theme, garland, particles }) with
 *    user-scoped localStorage and backend `/api/home_hub/status?action=theme_hub&user_id=<uid>`
 *  - Publishes global `--ht-*` CSS custom properties and `data-ht-theme` on `:root`
 *  - Passes immutable resolved theme snapshots to subscribed components (`HubSidebar`,
 *    `HubShell`, `HubSettingsUI`, `HubAssist`, and custom dashboards) via `window.HubTheme.subscribe()`
 *    and the `hub-theme-change` CustomEvent.
 *
 * Sidebar functionality lives in `hub-sidebar.js` (`window.HubSidebar`).
 * HA Chrome / dark system UI / dashboard CSS lives in `hub-shell.js` (`window.HubShell`).
 * Floating cog / garland / particles / settings modal lives in `hub-settings-ui.js` (`window.HubSettingsUI`).
 */
(() => {
  const HUB_THEME_VER = 145;
  if (window.__haSeasonalThemeEngineV145 || (window.__haSeasonalThemeVer || 0) >= HUB_THEME_VER) {
    return;
  }
  window.__haSeasonalThemeEngineV145 = true;
  window.__haSeasonalThemeVer = HUB_THEME_VER;

  // Clean up any legacy monolithic v<=139 timers/listeners on hot-upgrade
  if (Array.isArray(window.__haSeasonalTimers)) {
    window.__haSeasonalTimers.forEach((id) => clearInterval(id));
  }
  window.__haSeasonalTimers = [];
  if (typeof window.__haSeasonalResizeHandler === 'function') {
    window.removeEventListener('resize', window.__haSeasonalResizeHandler);
    window.__haSeasonalResizeHandler = null;
  }

  // === Theme Catalog & Categories ===

  const THEMES = {
    // --- SEASONS ---
    spring: {
      id: 'spring',
      category: 'seasons',
      name: 'Spring Blossom',
      subtitle: 'Fresh cherry blossom pink, soft lavender & meadow mint',
      emoji: '🌸',
      bgGradient: 'radial-gradient(circle at 18% 0%, #241838 0%, #10242b 55%, #091219 100%)',
      headerBg: 'linear-gradient(90deg, #211536 0%, #133036 50%, #211536 100%)',
      cardBg: 'rgba(22, 26, 44, 0.82)',
      cardBorder: 'rgba(244, 114, 182, 0.34)',
      accentPrimary: '#f472b6',
      accentSecondary: '#34d399',
      accentGradient: 'linear-gradient(135deg, #ec4899, #10b981)',
      accentGlow: 'rgba(244, 114, 182, 0.42)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #ec4899, #059669 75%)',
      dpadBorder: 'rgba(110, 231, 183, 0.65)',
      lightsColors: ['#f472b6', '#6ee7b7', '#c084fc', '#fde047'],
      particles: ['🌸', '🌷', '🦋', '🌿', '✨'],
    },
    summer: {
      id: 'summer',
      category: 'seasons',
      name: 'Summer Sunshine & Tropical',
      subtitle: 'Ocean turquoise, golden sunshine, sunset coral & palms',
      emoji: '☀️',
      bgGradient: 'radial-gradient(circle at 18% 0%, #0c3b49 0%, #2b1d0c 54%, #061821 100%)',
      headerBg: 'linear-gradient(90deg, #092c38 0%, #36220c 50%, #092c38 100%)',
      cardBg: 'rgba(11, 38, 48, 0.83)',
      cardBorder: 'rgba(6, 182, 212, 0.36)',
      accentPrimary: '#22d3ee',
      accentSecondary: '#f59e0b',
      accentGradient: 'linear-gradient(135deg, #0891b2, #f59e0b)',
      accentGlow: 'rgba(34, 211, 238, 0.44)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #0891b2, #d97706 75%)',
      dpadBorder: 'rgba(103, 232, 249, 0.65)',
      lightsColors: ['#22d3ee', '#fbbf24', '#fb7185', '#34d399', '#38bdf8'],
      particles: ['☀️', '🌴', '🌊', '🌺', '🕶️'],
    },
    autumn: {
      id: 'autumn',
      category: 'seasons',
      name: 'Autumn Foliage',
      subtitle: 'Crisp crimson maple leaves, spiced cider & golden oak',
      emoji: '🍁',
      bgGradient: 'radial-gradient(circle at 18% 0%, #3d160c 0%, #211008 55%, #110804 100%)',
      headerBg: 'linear-gradient(90deg, #2e1108 0%, #471c0a 50%, #2e1108 100%)',
      cardBg: 'rgba(42, 18, 10, 0.83)',
      cardBorder: 'rgba(234, 88, 12, 0.34)',
      accentPrimary: '#fb923c',
      accentSecondary: '#dc2626',
      accentGradient: 'linear-gradient(135deg, #dc2626, #f59e0b)',
      accentGlow: 'rgba(234, 88, 12, 0.44)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #dc2626, #b45309 75%)',
      dpadBorder: 'rgba(251, 146, 60, 0.65)',
      lightsColors: ['#ef4444', '#f97316', '#f59e0b', '#fbbf24'],
      particles: ['🍁', '🍂', '🍁', '🌰', '🍂'],
    },
    winter: {
      id: 'winter',
      category: 'seasons',
      name: 'Winter Wonderland',
      subtitle: 'Arctic crystal cyan, icy silver & gentle snowfall',
      emoji: '❄️',
      bgGradient: 'radial-gradient(circle at 20% 0%, #0c2d48 0%, #08182b 58%, #040c17 100%)',
      headerBg: 'linear-gradient(90deg, #0a2239 0%, #10375c 50%, #0a2239 100%)',
      cardBg: 'rgba(12, 32, 54, 0.82)',
      cardBorder: 'rgba(125, 211, 252, 0.34)',
      accentPrimary: '#7dd3fc',
      accentSecondary: '#38bdf8',
      accentGradient: 'linear-gradient(135deg, #0284c7, #38bdf8)',
      accentGlow: 'rgba(125, 211, 252, 0.45)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #0284c7, #0c4a6e 75%)',
      dpadBorder: 'rgba(186, 230, 253, 0.65)',
      lightsColors: ['#e0f2fe', '#7dd3fc', '#38bdf8', '#bae6fd'],
      particles: ['❄️', '❅', '❆', '❄️', '❅'],
    },

    // --- HOLIDAYS ---
    new_year: {
      id: 'new_year',
      category: 'holidays',
      name: 'New Year’s Eve Champagne & Gold',
      subtitle: 'Midnight obsidian, shimmering gold & fireworks',
      emoji: '🎆',
      bgGradient: 'radial-gradient(circle at 18% 0%, #2e2408 0%, #141109 55%, #080705 100%)',
      headerBg: 'linear-gradient(90deg, #1a1608 0%, #33280b 50%, #1a1608 100%)',
      cardBg: 'rgba(26, 22, 12, 0.84)',
      cardBorder: 'rgba(250, 204, 21, 0.35)',
      accentPrimary: '#facc15',
      accentSecondary: '#eab308',
      accentGradient: 'linear-gradient(135deg, #ca8a04, #eab308)',
      accentGlow: 'rgba(250, 204, 21, 0.42)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #ca8a04, #713f12 75%)',
      dpadBorder: 'rgba(254, 240, 138, 0.65)',
      lightsColors: ['#fef08a', '#facc15', '#eab308', '#ffffff'],
      particles: ['✨', '🥂', '🎆', '⭐', '✨'],
    },
    valentines: {
      id: 'valentines',
      category: 'holidays',
      name: 'Valentine’s Day Rose & Ruby',
      subtitle: 'Velvet crimson, rose pink & warm ruby glow',
      emoji: '💘',
      bgGradient: 'radial-gradient(circle at 18% 0%, #3b0a1e 0%, #1f0712 55%, #110309 100%)',
      headerBg: 'linear-gradient(90deg, #2e0817 0%, #4c0d27 50%, #2e0817 100%)',
      cardBg: 'rgba(42, 10, 24, 0.83)',
      cardBorder: 'rgba(244, 63, 94, 0.35)',
      accentPrimary: '#fb7185',
      accentSecondary: '#e11d48',
      accentGradient: 'linear-gradient(135deg, #e11d48, #db2777)',
      accentGlow: 'rgba(244, 63, 94, 0.45)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #e11d48, #881337 75%)',
      dpadBorder: 'rgba(253, 164, 175, 0.65)',
      lightsColors: ['#fb7185', '#f43f5e', '#f472b6', '#ffe4e6'],
      particles: ['💘', '💖', '🌹', '✨', '💕'],
    },
    st_patricks: {
      id: 'st_patricks',
      category: 'holidays',
      name: 'St. Patrick’s Emerald Isle',
      subtitle: 'Celtic emerald green, shamrock clover & lucky gold',
      emoji: '☘️',
      bgGradient: 'radial-gradient(circle at 18% 0%, #06331b 0%, #041c0f 55%, #020f08 100%)',
      headerBg: 'linear-gradient(90deg, #052915 0%, #094223 50%, #052915 100%)',
      cardBg: 'rgba(7, 38, 21, 0.84)',
      cardBorder: 'rgba(34, 197, 94, 0.35)',
      accentPrimary: '#22c55e',
      accentSecondary: '#eab308',
      accentGradient: 'linear-gradient(135deg, #16a34a, #ca8a04)',
      accentGlow: 'rgba(34, 197, 94, 0.45)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #16a34a, #14532d 75%)',
      dpadBorder: 'rgba(134, 239, 172, 0.65)',
      lightsColors: ['#22c55e', '#4ade80', '#facc15', '#16a34a'],
      particles: ['☘️', '🍀', '✨', '🪙', '☘️'],
    },
    easter: {
      id: 'easter',
      category: 'holidays',
      name: 'Easter Pastel & Egg Hunt',
      subtitle: 'Pastel lavender, tulip pink, sunny yellow & bunnies',
      emoji: '🐣',
      bgGradient: 'radial-gradient(circle at 18% 0%, #2a183b 0%, #141c2e 55%, #0b101c 100%)',
      headerBg: 'linear-gradient(90deg, #241433 0%, #172a3a 50%, #241433 100%)',
      cardBg: 'rgba(28, 22, 46, 0.82)',
      cardBorder: 'rgba(192, 132, 252, 0.34)',
      accentPrimary: '#c084fc',
      accentSecondary: '#f472b6',
      accentGradient: 'linear-gradient(135deg, #a855f7, #ec4899)',
      accentGlow: 'rgba(192, 132, 252, 0.44)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #a855f7, #db2777 75%)',
      dpadBorder: 'rgba(249, 168, 212, 0.65)',
      lightsColors: ['#f472b6', '#c084fc', '#6ee7b7', '#fde047'],
      particles: ['🐣', '🐰', '🥚', '🌷', '✨'],
    },
    earth_day: {
      id: 'earth_day',
      category: 'holidays',
      name: 'Earth Day',
      subtitle: 'Deep forest emerald, planet ocean blue & eco-leaf glow',
      emoji: '🌍',
      bgGradient: 'radial-gradient(circle at 18% 0%, #063729 0%, #07283b 55%, #041218 100%)',
      headerBg: 'linear-gradient(90deg, #052c21 0%, #0a364a 50%, #052c21 100%)',
      cardBg: 'rgba(7, 34, 38, 0.84)',
      cardBorder: 'rgba(34, 197, 94, 0.36)',
      accentPrimary: '#22c55e',
      accentSecondary: '#38bdf8',
      accentGradient: 'linear-gradient(135deg, #16a34a, #0284c7)',
      accentGlow: 'rgba(34, 197, 94, 0.44)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #16a34a, #0369a1 75%)',
      dpadBorder: 'rgba(134, 239, 172, 0.68)',
      lightsColors: ['#22c55e', '#38bdf8', '#4ade80', '#0ea5e9'],
      particles: ['🌍', '🌱', '🍃', '🌿', '💧'],
    },
    teacher_day: {
      id: 'teacher_day',
      category: 'holidays',
      name: 'Teacher Appreciation Day',
      subtitle: 'Chalkboard emerald, crimson apple & gold star honors',
      emoji: '🍎',
      bgGradient: 'radial-gradient(circle at 18% 0%, #0f3626 0%, #2b1612 55%, #0b1411 100%)',
      headerBg: 'linear-gradient(90deg, #0c2b1e 0%, #3b1712 50%, #0c2b1e 100%)',
      cardBg: 'rgba(17, 34, 28, 0.84)',
      cardBorder: 'rgba(251, 191, 36, 0.36)',
      accentPrimary: '#ef4444',
      accentSecondary: '#fbbf24',
      accentGradient: 'linear-gradient(135deg, #dc2626, #f59e0b)',
      accentGlow: 'rgba(239, 68, 68, 0.44)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #dc2626, #b45309 75%)',
      dpadBorder: 'rgba(253, 224, 71, 0.68)',
      lightsColors: ['#ef4444', '#fbbf24', '#34d399', '#38bdf8'],
      particles: ['🍎', '✏️', '📚', '⭐', '🎓'],
    },
    mothers_day: {
      id: 'mothers_day',
      category: 'holidays',
      name: 'Mother’s Day',
      subtitle: 'Blossom rose, royal plum, spring tulips & champagne gold',
      emoji: '💐',
      bgGradient: 'radial-gradient(circle at 18% 0%, #3d1230 0%, #240d29 55%, #120716 100%)',
      headerBg: 'linear-gradient(90deg, #320e27 0%, #4a153a 50%, #2c0d29 100%)',
      cardBg: 'rgba(42, 16, 38, 0.84)',
      cardBorder: 'rgba(244, 114, 182, 0.38)',
      accentPrimary: '#f472b6',
      accentSecondary: '#fbbf24',
      accentGradient: 'linear-gradient(135deg, #ec4899, #f59e0b)',
      accentGlow: 'rgba(244, 114, 182, 0.46)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #ec4899, #a21caf 75%)',
      dpadBorder: 'rgba(251, 207, 232, 0.72)',
      lightsColors: ['#f472b6', '#fda4af', '#c084fc', '#fde047'],
      particles: ['💐', '🌷', '🌸', '💖', '✨'],
    },
    memorial_day: {
      id: 'memorial_day',
      category: 'holidays',
      name: 'Memorial Day',
      subtitle: 'Honor navy, remembrance poppy crimson & starlight silver',
      emoji: '🎖️',
      bgGradient: 'radial-gradient(circle at 18% 0%, #0d1f44 0%, #2b0c18 54%, #080d1c 100%)',
      headerBg: 'linear-gradient(90deg, #0b1938 0%, #380f1d 50%, #0b1938 100%)',
      cardBg: 'rgba(14, 24, 48, 0.85)',
      cardBorder: 'rgba(239, 68, 68, 0.36)',
      accentPrimary: '#ef4444',
      accentSecondary: '#60a5fa',
      accentGradient: 'linear-gradient(135deg, #b91c1c, #1d4ed8)',
      accentGlow: 'rgba(239, 68, 68, 0.44)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #1d4ed8, #991b1b 75%)',
      dpadBorder: 'rgba(226, 232, 240, 0.7)',
      lightsColors: ['#ef4444', '#f8fafc', '#3b82f6', '#fbbf24'],
      particles: ['🇺🇸', '⭐', '🌺', '✨', '🎖️'],
    },
    fathers_day: {
      id: 'fathers_day',
      category: 'holidays',
      name: 'Father’s Day',
      subtitle: 'Tailored navy, burnished amber gold & crisp steel blue',
      emoji: '👔',
      bgGradient: 'radial-gradient(circle at 18% 0%, #0f223d 0%, #1d1a16 55%, #080e19 100%)',
      headerBg: 'linear-gradient(90deg, #0c1b33 0%, #2a2115 50%, #0c1b33 100%)',
      cardBg: 'rgba(15, 27, 46, 0.85)',
      cardBorder: 'rgba(56, 189, 248, 0.35)',
      accentPrimary: '#38bdf8',
      accentSecondary: '#f59e0b',
      accentGradient: 'linear-gradient(135deg, #0284c7, #d97706)',
      accentGlow: 'rgba(56, 189, 248, 0.44)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #0369a1, #b45309 75%)',
      dpadBorder: 'rgba(186, 230, 253, 0.68)',
      lightsColors: ['#38bdf8', '#f59e0b', '#94a3b8', '#60a5fa'],
      particles: ['👔', '🏆', '⭐', '🛠️', '💙'],
    },
    july4: {
      id: 'july4',
      category: 'holidays',
      name: '4th of July Stars & Stripes',
      subtitle: 'Patriot navy, ruby red, starlight white & fireworks',
      emoji: '🇺🇸',
      bgGradient: 'radial-gradient(circle at 18% 0%, #111e42 0%, #290b14 52%, #080d1f 100%)',
      headerBg: 'linear-gradient(90deg, #0f1b3d 0%, #3b0d18 50%, #0f1b3d 100%)',
      cardBg: 'rgba(15, 25, 52, 0.84)',
      cardBorder: 'rgba(96, 165, 250, 0.35)',
      accentPrimary: '#60a5fa',
      accentSecondary: '#ef4444',
      accentGradient: 'linear-gradient(135deg, #2563eb, #dc2626)',
      accentGlow: 'rgba(96, 165, 250, 0.45)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #2563eb, #991b1b 75%)',
      dpadBorder: 'rgba(255, 255, 255, 0.65)',
      lightsColors: ['#ef4444', '#ffffff', '#3b82f6', '#ef4444', '#ffffff', '#3b82f6'],
      particles: ['🎆', '⭐', '🇺🇸', '✨', '🎇'],
    },
    halloween: {
      id: 'halloween',
      category: 'holidays',
      name: 'Halloween Spooky Night',
      subtitle: 'Pumpkin orange, haunted violet & eerie midnight glow',
      emoji: '🎃',
      bgGradient: 'radial-gradient(circle at 18% 0%, #2e1042 0%, #1a0b26 52%, #0c0612 100%)',
      headerBg: 'linear-gradient(90deg, #1f0a2e 0%, #3b1308 50%, #1f0a2e 100%)',
      cardBg: 'rgba(28, 13, 40, 0.84)',
      cardBorder: 'rgba(249, 115, 22, 0.35)',
      accentPrimary: '#f97316',
      accentSecondary: '#a855f7',
      accentGradient: 'linear-gradient(135deg, #ea580c, #9333ea)',
      accentGlow: 'rgba(249, 115, 22, 0.45)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #ea580c, #581c87 75%)',
      dpadBorder: 'rgba(251, 146, 60, 0.65)',
      lightsColors: ['#f97316', '#a855f7', '#84cc16', '#f97316'],
      particles: ['🎃', '🦇', '👻', '🕸️', '🍂'],
    },
    veterans_day: {
      id: 'veterans_day',
      category: 'holidays',
      name: 'Veterans Day',
      subtitle: 'Dress-blue navy, honor brass gold & patriotic service stars',
      emoji: '🦅',
      bgGradient: 'radial-gradient(circle at 18% 0%, #0b2247 0%, #241a08 55%, #060c1a 100%)',
      headerBg: 'linear-gradient(90deg, #091a38 0%, #30220a 50%, #091a38 100%)',
      cardBg: 'rgba(13, 25, 48, 0.85)',
      cardBorder: 'rgba(251, 191, 36, 0.38)',
      accentPrimary: '#fbbf24',
      accentSecondary: '#3b82f6',
      accentGradient: 'linear-gradient(135deg, #1d4ed8, #d97706)',
      accentGlow: 'rgba(251, 191, 36, 0.45)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #1d4ed8, #b45309 75%)',
      dpadBorder: 'rgba(253, 224, 71, 0.72)',
      lightsColors: ['#fbbf24', '#3b82f6', '#f8fafc', '#ef4444'],
      particles: ['🇺🇸', '⭐', '🎖️', '🦅', '✨'],
    },
    thanksgiving: {
      id: 'thanksgiving',
      category: 'holidays',
      name: 'Thanksgiving Harvest',
      subtitle: 'Warm amber, burnt orange, maple gold & harvest leaves',
      emoji: '🦃',
      bgGradient: 'radial-gradient(circle at 18% 0%, #3b1d0c 0%, #1c1008 55%, #0f0804 100%)',
      headerBg: 'linear-gradient(90deg, #2b1408 0%, #3d1c0a 50%, #271106 100%)',
      cardBg: 'rgba(38, 20, 10, 0.82)',
      cardBorder: 'rgba(245, 158, 11, 0.30)',
      accentPrimary: '#f59e0b',
      accentSecondary: '#ea580c',
      accentGradient: 'linear-gradient(135deg, #ea580c, #d97706)',
      accentGlow: 'rgba(245, 158, 11, 0.42)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #ea580c, #9a3412 75%)',
      dpadBorder: 'rgba(251, 146, 60, 0.6)',
      lightsColors: ['#f59e0b', '#ea580c', '#dc2626', '#fbbf24', '#d97706'],
      particles: ['🍁', '🍂', '🍂', '🍁', '🌾'],
    },
    christmas: {
      id: 'christmas',
      category: 'holidays',
      name: 'Christmas & Holiday Lights',
      subtitle: 'Evergreen pine, crimson red, warm gold & twinkling lights',
      emoji: '🎄',
      bgGradient: 'radial-gradient(circle at 15% 0%, #0d2e1f 0%, #2a0c12 52%, #071710 100%)',
      headerBg: 'linear-gradient(90deg, #0b291b 0%, #3b0d15 50%, #0b291b 100%)',
      cardBg: 'rgba(13, 33, 24, 0.84)',
      cardBorder: 'rgba(239, 68, 68, 0.34)',
      accentPrimary: '#ef4444',
      accentSecondary: '#10b981',
      accentGradient: 'linear-gradient(135deg, #dc2626, #15803d)',
      accentGlow: 'rgba(239, 68, 68, 0.45)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #dc2626, #7f1d1d 75%)',
      dpadBorder: 'rgba(250, 204, 21, 0.65)',
      lightsColors: ['#ef4444', '#22c55e', '#eab308', '#3b82f6', '#f97316'],
      particles: ['❄️', '❅', '🎄', '✨', '❄️'],
    },

    // --- FUN ---
    default: {
      id: 'default',
      category: 'fun',
      name: 'Classic Midnight',
      subtitle: 'Signature deep slate & sky-blue glass',
      emoji: '🌑',
      bgGradient: 'radial-gradient(circle at 18% 0%, #151f38 0%, #090d16 58%, #05080f 100%)',
      headerBg: 'linear-gradient(90deg, #0f172a 0%, #131c31 100%)',
      cardBg: 'rgba(15, 23, 42, 0.80)',
      cardBorder: 'rgba(148, 163, 184, 0.18)',
      accentPrimary: '#38bdf8',
      accentSecondary: '#6366f1',
      accentGradient: 'linear-gradient(135deg, #0284c7, #4f46e5)',
      accentGlow: 'rgba(56, 189, 248, 0.35)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #6d28d9, #4c1d95 75%)',
      dpadBorder: 'rgba(167, 139, 250, 0.5)',
      lightsColors: [],
      particles: [],
    },
    birthday: {
      id: 'birthday',
      category: 'fun',
      name: 'Birthday Party & Confetti',
      subtitle: 'Auto-runs on configured user birthdays · Balloons, cake & confetti',
      emoji: '🎂',
      bgGradient: 'radial-gradient(circle at 18% 0%, #3b1045 0%, #171238 52%, #0a081c 100%)',
      headerBg: 'linear-gradient(90deg, #2e0c38 0%, #1d1447 50%, #360e2a 100%)',
      cardBg: 'rgba(32, 14, 48, 0.84)',
      cardBorder: 'rgba(236, 72, 153, 0.38)',
      accentPrimary: '#f472b6',
      accentSecondary: '#38bdf8',
      accentGradient: 'linear-gradient(135deg, #ec4899, #8b5cf6, #06b6d4)',
      accentGlow: 'rgba(236, 72, 153, 0.46)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #ec4899, #6d28d9 75%)',
      dpadBorder: 'rgba(250, 204, 21, 0.72)',
      lightsColors: ['#f472b6', '#38bdf8', '#facc15', '#a855f7', '#4ade80', '#fb7185'],
      particles: ['🎂', '🎈', '🎉', '🎊', '🥳', '✨'],
    },
    cyberpunk: {
      id: 'cyberpunk',
      category: 'fun',
      name: 'Neon Cyberpunk',
      subtitle: 'Synthwave hot magenta, electric cyan & neon glow',
      emoji: '⚡',
      bgGradient: 'radial-gradient(circle at 18% 0%, #38083a 0%, #0d1636 54%, #060612 100%)',
      headerBg: 'linear-gradient(90deg, #2a0730 0%, #0c2240 50%, #2a0730 100%)',
      cardBg: 'rgba(20, 12, 38, 0.85)',
      cardBorder: 'rgba(232, 121, 249, 0.42)',
      accentPrimary: '#e879f9',
      accentSecondary: '#22d3ee',
      accentGradient: 'linear-gradient(135deg, #d946ef, #06b6d4)',
      accentGlow: 'rgba(232, 121, 249, 0.5)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #d946ef, #0891b2 75%)',
      dpadBorder: 'rgba(34, 211, 238, 0.75)',
      lightsColors: ['#e879f9', '#22d3ee', '#facc15', '#a855f7', '#38bdf8'],
      particles: ['⚡', '✨', '💠', '🔮', '⚡'],
    },
    galaxy: {
      id: 'galaxy',
      category: 'fun',
      name: 'Cosmic Galaxy',
      subtitle: 'Deep nebula indigo, shooting stars & starlight',
      emoji: '🌌',
      bgGradient: 'radial-gradient(circle at 20% 0%, #1e1047 0%, #0b102c 55%, #040614 100%)',
      headerBg: 'linear-gradient(90deg, #160c36 0%, #1a1b4b 50%, #10092b 100%)',
      cardBg: 'rgba(16, 15, 42, 0.85)',
      cardBorder: 'rgba(129, 140, 248, 0.38)',
      accentPrimary: '#818cf8',
      accentSecondary: '#c084fc',
      accentGradient: 'linear-gradient(135deg, #4f46e5, #9333ea)',
      accentGlow: 'rgba(129, 140, 248, 0.46)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #6366f1, #312e81 75%)',
      dpadBorder: 'rgba(196, 181, 253, 0.7)',
      lightsColors: ['#818cf8', '#c084fc', '#38bdf8', '#fde047'],
      particles: ['⭐', '✨', '🪐', '🚀', '🌟'],
    },
    ocean: {
      id: 'ocean',
      category: 'fun',
      name: 'Deep Ocean Reef',
      subtitle: 'Bioluminescent aqua, seafoam teal & drifting bubbles',
      emoji: '🐠',
      bgGradient: 'radial-gradient(circle at 18% 0%, #07384d 0%, #061f33 56%, #030e1a 100%)',
      headerBg: 'linear-gradient(90deg, #062b3d 0%, #0a4254 50%, #062b3d 100%)',
      cardBg: 'rgba(8, 30, 46, 0.84)',
      cardBorder: 'rgba(45, 212, 191, 0.36)',
      accentPrimary: '#2dd4bf',
      accentSecondary: '#38bdf8',
      accentGradient: 'linear-gradient(135deg, #0d9488, #0284c7)',
      accentGlow: 'rgba(45, 212, 191, 0.44)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #0d9488, #075985 75%)',
      dpadBorder: 'rgba(94, 234, 212, 0.68)',
      lightsColors: ['#2dd4bf', '#38bdf8', '#67e8f9', '#34d399'],
      particles: ['🫧', '🐠', '🌊', '🐚', '🫧'],
    },
    arcade: {
      id: 'arcade',
      category: 'fun',
      name: 'Retro Arcade',
      subtitle: 'CRT matrix emerald, laser violet & 8-bit neon',
      emoji: '🕹️',
      bgGradient: 'radial-gradient(circle at 18% 0%, #093024 0%, #190c33 55%, #050a0c 100%)',
      headerBg: 'linear-gradient(90deg, #08261d 0%, #241047 50%, #08261d 100%)',
      cardBg: 'rgba(11, 24, 30, 0.85)',
      cardBorder: 'rgba(52, 211, 153, 0.4)',
      accentPrimary: '#34d399',
      accentSecondary: '#a855f7',
      accentGradient: 'linear-gradient(135deg, #10b981, #7c3aed)',
      accentGlow: 'rgba(52, 211, 153, 0.46)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #10b981, #5b21b6 75%)',
      dpadBorder: 'rgba(110, 231, 183, 0.7)',
      lightsColors: ['#34d399', '#a855f7', '#facc15', '#38bdf8'],
      particles: ['🕹️', '👾', '🎮', '✨', '⚡'],
    },
    code: {
      id: 'code',
      category: 'fun',
      name: 'Matrix Code',
      subtitle: 'Phosphor terminal green, digital rain streams & hacker HUD',
      emoji: '💻',
      bgGradient: 'radial-gradient(circle at 18% 0%, #052e16 0%, #021208 55%, #010703 100%)',
      headerBg: 'linear-gradient(90deg, #021a0a 0%, #063819 50%, #021a0a 100%)',
      cardBg: 'rgba(3, 20, 10, 0.88)',
      cardBorder: 'rgba(0, 255, 65, 0.36)',
      accentPrimary: '#00ff41',
      accentSecondary: '#22c55e',
      accentGradient: 'linear-gradient(135deg, #059669, #00c853)',
      accentGlow: 'rgba(0, 255, 65, 0.46)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #16a34a, #052e16 75%)',
      dpadBorder: 'rgba(134, 239, 172, 0.72)',
      lightsColors: ['#00ff41', '#22c55e', '#86efac', '#059669'],
      particles: ['0', '1'],
      matrixRain: true,
    },
    unicorn: {
      id: 'unicorn',
      category: 'fun',
      name: 'Unicorn Magic',
      subtitle: 'Rainbow sparkles, cotton-candy pink, lavender & stardust',
      emoji: '🦄',
      bgGradient: 'radial-gradient(circle at 18% 0%, #3d1259 0%, #221145 50%, #0e0722 100%)',
      headerBg: 'linear-gradient(90deg, #35104f 0%, #4c1d73 50%, #1f2259 100%)',
      cardBg: 'rgba(38, 16, 62, 0.84)',
      cardBorder: 'rgba(244, 114, 182, 0.44)',
      accentPrimary: '#f472b6',
      accentSecondary: '#a78bfa',
      accentGradient: 'linear-gradient(135deg, #ec4899, #a855f7, #38bdf8)',
      accentGlow: 'rgba(244, 114, 182, 0.5)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #f472b6, #7c3aed 75%)',
      dpadBorder: 'rgba(253, 224, 71, 0.75)',
      lightsColors: ['#f472b6', '#c084fc', '#67e8f9', '#fde047', '#86efac', '#fda4af'],
      particles: ['🦄', '🌈', '✨', '⭐', '💖', '🌸'],
    },
    puppies: {
      id: 'puppies',
      category: 'fun',
      name: 'Playful Puppies',
      subtitle: 'Golden retriever warmth, paw prints, bones & tennis balls',
      emoji: '🐶',
      bgGradient: 'radial-gradient(circle at 18% 0%, #3d2410 0%, #24160b 54%, #100904 100%)',
      headerBg: 'linear-gradient(90deg, #2e1a0b 0%, #4a2a11 50%, #29170a 100%)',
      cardBg: 'rgba(42, 24, 12, 0.86)',
      cardBorder: 'rgba(251, 191, 36, 0.42)',
      accentPrimary: '#fbbf24',
      accentSecondary: '#38bdf8',
      accentGradient: 'linear-gradient(135deg, #f59e0b, #ea580c)',
      accentGlow: 'rgba(251, 191, 36, 0.46)',
      dpadCenter: 'radial-gradient(circle at 35% 30%, #f59e0b, #b45309 75%)',
      dpadBorder: 'rgba(125, 211, 252, 0.75)',
      lightsColors: ['#fbbf24', '#fb923c', '#38bdf8', '#f472b6', '#4ade80'],
      particles: ['🐶', '🐾', '🦴', '🐕', '💛', '🎾'],
    },
  };

  const THEME_CATEGORIES = [
    { id: 'seasons', label: 'Seasons', emoji: '🍂' },
    { id: 'holidays', label: 'Holidays', emoji: '🎉' },
    { id: 'fun', label: 'Fun', emoji: '🎨' },
  ];

  // === Per-Theme Animated Brand Emblems & Backdrops ===

  // Animated brand emblems & ambient backdrops per theme (passed to sidebar, assist dialog, etc.)
  const THEME_BRAND_FX = {
    code: {
      cls: 'fx-matrix',
      anim: 'haFxPulse 1.8s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><rect x="2" y="3.5" width="24" height="21" rx="4" fill="#021408" stroke="#00ff41" stroke-width="1.6"/><path d="M7.5 10.5l4 3.5-4 3.5" fill="none" stroke="#00ff41" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/><rect x="13.5" y="16" width="6.5" height="2.2" rx="0.8" fill="#86efac"><animate attributeName="opacity" values="1;0.1;1" dur="0.9s" repeatCount="indefinite"/></rect><circle cx="6.5" cy="6.8" r="0.9" fill="#00ff41" opacity="0.7"/><circle cx="9.5" cy="6.8" r="0.9" fill="#22c55e" opacity="0.5"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><g font-family="Consolas,monospace" font-size="9" fill="#00ff41" opacity="0.24"><text x="14" y="14">01<animate attributeName="y" values="-6;64" dur="3.4s" repeatCount="indefinite"/></text><text x="58" y="28">ｱ1<animate attributeName="y" values="-10;64" dur="2.7s" repeatCount="indefinite"/></text><text x="116" y="18">10<animate attributeName="y" values="-8;64" dur="3.9s" repeatCount="indefinite"/></text><text x="172" y="36">ｶ0<animate attributeName="y" values="-12;64" dur="2.9s" repeatCount="indefinite"/></text><text x="214" y="22">01<animate attributeName="y" values="-6;64" dur="3.2s" repeatCount="indefinite"/></text></g></svg>`,
    },
    christmas: {
      cls: 'fx-shimmer',
      anim: 'haFxSway 2.8s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><line x1="14" y1="1.5" x2="14" y2="6" stroke="#fde047" stroke-width="1.6"/><rect x="11.5" y="5.5" width="5" height="2.6" rx="1" fill="#fbbf24"/><circle cx="14" cy="16.5" r="8.5" fill="#dc2626" stroke="#fca5a5" stroke-width="1.1"/><path d="M6.5 16.5Q14 12.5 21.5 16.5" fill="none" stroke="#fde047" stroke-width="1.8"/><circle cx="11" cy="13" r="1.7" fill="#ffffff" opacity="0.55"/><circle cx="14" cy="19.8" r="1.4" fill="#22c55e"><animate attributeName="opacity" values="0.5;1;0.5" dur="1.4s" repeatCount="indefinite"/></circle></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="38" cy="12" r="1.8" fill="#fef08a"><animate attributeName="opacity" values="0.2;0.9;0.2" dur="2s" repeatCount="indefinite"/></circle><circle cx="132" cy="44" r="1.6" fill="#86efac"><animate attributeName="opacity" values="0.8;0.2;0.8" dur="2.4s" repeatCount="indefinite"/></circle><circle cx="206" cy="16" r="2" fill="#fca5a5"><animate attributeName="opacity" values="0.3;0.95;0.3" dur="1.8s" repeatCount="indefinite"/></circle></svg>`,
    },
    thanksgiving: {
      cls: 'fx-warm',
      anim: 'haFxBob 2.4s ease-in-out infinite',
      rightAnim: 'haFxSway 2.8s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="23" height="23"><g><ellipse cx="14" cy="11" rx="2.6" ry="7.2" fill="#dc2626" transform="rotate(-48 14 15)"/><ellipse cx="14" cy="10.4" rx="2.6" ry="7.6" fill="#f59e0b" transform="rotate(-24 14 15)"/><ellipse cx="14" cy="10" rx="2.6" ry="7.8" fill="#ea580c"/><ellipse cx="14" cy="10.4" rx="2.6" ry="7.6" fill="#facc15" transform="rotate(24 14 15)"/><ellipse cx="14" cy="11" rx="2.6" ry="7.2" fill="#dc2626" transform="rotate(48 14 15)"/></g><ellipse cx="14" cy="17.4" rx="5.8" ry="5.1" fill="#92400e" stroke="#d97706" stroke-width="0.8"/><ellipse cx="9.8" cy="17.8" rx="2" ry="3.1" fill="#78350f" transform="rotate(-14 9.8 17.8)"/><ellipse cx="18.2" cy="17.8" rx="2" ry="3.1" fill="#78350f" transform="rotate(14 18.2 17.8)"/><circle cx="14" cy="13.2" r="3.1" fill="#b45309"/><circle cx="12.9" cy="12.7" r="0.65" fill="#ffffff"/><circle cx="15.1" cy="12.7" r="0.65" fill="#ffffff"/><circle cx="12.9" cy="12.7" r="0.32" fill="#0f172a"/><circle cx="15.1" cy="12.7" r="0.32" fill="#0f172a"/><polygon points="14,13.6 12.7,15.1 15.3,15.1" fill="#fbbf24"/><path d="M14.7 14.8c.9.5 1 1.7.1 2.2-.7.4-1.3-.3-1-1.2" fill="#ef4444"/><path d="M12 22.3v2.4M16 22.3v2.4M10.7 24.7h2.6M14.7 24.7h2.6" stroke="#f59e0b" stroke-width="1.3" stroke-linecap="round"/></svg>`,
      rightSvg: `<svg viewBox="0 0 28 28" width="23" height="23"><path d="M10 6.5c-.6-1.2.4-2.2 0-3.4M15.2 5.8c-.6-1.2.4-2.2 0-3.4" fill="none" stroke="#fef08a" stroke-width="1.2" stroke-linecap="round" opacity="0.72"><animate attributeName="opacity" values="0.25;0.85;0.25" dur="2s" repeatCount="indefinite"/></path><path d="M20.2 14.8l3.5-1.2a1.7 1.7 0 0 1 1.6 2.7 1.7 1.7 0 0 1-1.9 2.3l-3.2-1.1z" fill="#fef3c7" stroke="#d97706" stroke-width="0.7"/><ellipse cx="13.5" cy="16.2" rx="8.6" ry="6.4" fill="#b45309" stroke="#f59e0b" stroke-width="0.9"/><path d="M11 10.6c2.8 1.5 5 4.2 5.8 7.8M14.6 10.2c2.4 1.4 4.2 3.8 4.8 7M10.6 17.8c2.8-1.4 5.8-3.4 8.2-6" fill="none" stroke="#fde68a" stroke-width="0.9" opacity="0.6"/><ellipse cx="8.6" cy="16.4" rx="4.2" ry="5.5" fill="#fb7185" stroke="#fecdd3" stroke-width="1.1"/><ellipse cx="8.6" cy="16.4" rx="2.9" ry="4" fill="#f43f5e" opacity="0.55"/><circle cx="8.8" cy="16.4" r="1.4" fill="#fef3c7" stroke="#fda4af" stroke-width="0.6"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="48" cy="14" r="2" fill="#fbbf24" opacity="0.45"><animate attributeName="cy" values="10;46;10" dur="5s" repeatCount="indefinite"/></circle><circle cx="188" cy="38" r="2.2" fill="#f97316" opacity="0.4"><animate attributeName="cy" values="44;12;44" dur="4.6s" repeatCount="indefinite"/></circle></svg>`,
    },
    halloween: {
      cls: 'fx-spooky',
      anim: 'haFxBob 2.4s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><path d="M13 6.5c0-2 1.2-3.5 3-3.5" fill="none" stroke="#4ade80" stroke-width="2" stroke-linecap="round"/><ellipse cx="14" cy="16" rx="9.5" ry="8" fill="#f97316" stroke="#fdba74" stroke-width="1"/><polygon points="9.5,14.5 11.8,12 12.8,14.5" fill="#fef08a"><animate attributeName="opacity" values="0.65;1;0.65" dur="1.3s" repeatCount="indefinite"/></polygon><polygon points="18.5,14.5 16.2,12 15.2,14.5" fill="#fef08a"><animate attributeName="opacity" values="0.65;1;0.65" dur="1.3s" repeatCount="indefinite"/></polygon><path d="M9 18.2l2 1.4 1.5-1.2 1.5 1.4 1.5-1.4 1.5 1.2 2-1.4" fill="none" stroke="#fef08a" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="64" cy="16" r="1.8" fill="#c084fc"><animate attributeName="opacity" values="0.2;0.85;0.2" dur="2.1s" repeatCount="indefinite"/></circle><circle cx="195" cy="40" r="2" fill="#fb923c"><animate attributeName="opacity" values="0.8;0.2;0.8" dur="1.9s" repeatCount="indefinite"/></circle></svg>`,
    },
    veterans_day: {
      cls: 'fx-warm',
      anim: 'haFxPulse 2.2s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><rect x="8.5" y="2.5" width="3.5" height="8" rx="0.7" fill="#dc2626"/><rect x="12" y="2.5" width="4" height="8" fill="#f8fafc"/><rect x="16" y="2.5" width="3.5" height="8" rx="0.7" fill="#2563eb"/><rect x="7.5" y="9.5" width="13" height="2.2" rx="1" fill="#fbbf24"/><polygon points="14,11.6 15.9,16.1 20.8,16.5 17.1,19.7 18.2,24.5 14,21.9 9.8,24.5 10.9,19.7 7.2,16.5 12.1,16.1" fill="#fbbf24" stroke="#fef08a" stroke-width="0.9" stroke-linejoin="round"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="44" cy="14" r="1.8" fill="#fbbf24"><animate attributeName="opacity" values="0.2;0.95;0.2" dur="1.9s" repeatCount="indefinite"/></circle><circle cx="136" cy="40" r="1.7" fill="#f8fafc"><animate attributeName="opacity" values="0.9;0.2;0.9" dur="2.2s" repeatCount="indefinite"/></circle><circle cx="204" cy="18" r="1.8" fill="#60a5fa"><animate attributeName="opacity" values="0.2;0.95;0.2" dur="1.8s" repeatCount="indefinite"/></circle></svg>`,
    },
    winter: {
      cls: 'fx-frost',
      anim: 'haFxSpinSlow 14s linear infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><g stroke="#bae6fd" stroke-width="1.7" stroke-linecap="round"><line x1="14" y1="3" x2="14" y2="25"/><line x1="4.5" y1="8.5" x2="23.5" y2="19.5"/><line x1="23.5" y1="8.5" x2="4.5" y2="19.5"/><path d="M11.5 6l2.5 2.3L16.5 6M11.5 22l2.5-2.3L16.5 22M6.2 12l2.6-.7-.7-2.6M21.8 16l-2.6.7.7 2.6" fill="none" stroke="#38bdf8" stroke-width="1.4"/></g><circle cx="14" cy="14" r="2.2" fill="#ffffff"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="32" cy="10" r="1.5" fill="#e0f2fe"><animate attributeName="cy" values="4;54" dur="4s" repeatCount="indefinite"/></circle><circle cx="144" cy="24" r="1.8" fill="#7dd3fc"><animate attributeName="cy" values="0;56" dur="3.4s" repeatCount="indefinite"/></circle><circle cx="212" cy="18" r="1.4" fill="#ffffff"><animate attributeName="cy" values="6;56" dur="4.6s" repeatCount="indefinite"/></circle></svg>`,
    },
    spring: {
      cls: 'fx-shimmer',
      anim: 'haFxSway 3s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><g fill="#f472b6" stroke="#fbcfe8" stroke-width="0.8"><ellipse cx="14" cy="7.5" rx="3.3" ry="5"/><ellipse cx="20.2" cy="12" rx="3.3" ry="5" transform="rotate(72 20.2 12)"/><ellipse cx="17.8" cy="19.2" rx="3.3" ry="5" transform="rotate(144 17.8 19.2)"/><ellipse cx="10.2" cy="19.2" rx="3.3" ry="5" transform="rotate(-144 10.2 19.2)"/><ellipse cx="7.8" cy="12" rx="3.3" ry="5" transform="rotate(-72 7.8 12)"/></g><circle cx="14" cy="14" r="3" fill="#fde047"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="52" cy="16" r="2" fill="#f9a8d4" opacity="0.5"><animate attributeName="opacity" values="0.2;0.8;0.2" dur="2.6s" repeatCount="indefinite"/></circle><circle cx="192" cy="36" r="2" fill="#6ee7b7" opacity="0.5"><animate attributeName="opacity" values="0.8;0.2;0.8" dur="2.9s" repeatCount="indefinite"/></circle></svg>`,
    },
    summer: {
      cls: 'fx-warm',
      anim: 'haFxSpinSlow 16s linear infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><g stroke="#fbbf24" stroke-width="2" stroke-linecap="round"><line x1="14" y1="2.2" x2="14" y2="5.4"/><line x1="14" y1="22.6" x2="14" y2="25.8"/><line x1="2.2" y1="14" x2="5.4" y2="14"/><line x1="22.6" y1="14" x2="25.8" y2="14"/><line x1="5.7" y1="5.7" x2="7.9" y2="7.9"/><line x1="20.1" y1="20.1" x2="22.3" y2="22.3"/><line x1="22.3" y1="5.7" x2="20.1" y2="7.9"/><line x1="7.9" y1="20.1" x2="5.7" y2="22.3"/></g><circle cx="14" cy="14" r="5.5" fill="#fde047" stroke="#f59e0b" stroke-width="1.4"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="44" cy="18" r="2.2" fill="#22d3ee" opacity="0.45"><animate attributeName="opacity" values="0.2;0.85;0.2" dur="2.2s" repeatCount="indefinite"/></circle><circle cx="196" cy="28" r="2" fill="#fde047" opacity="0.45"><animate attributeName="opacity" values="0.8;0.2;0.8" dur="2.5s" repeatCount="indefinite"/></circle></svg>`,
    },
    autumn: {
      cls: 'fx-warm',
      anim: 'haFxSway 3s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><path d="M14 3.2c5.5 3.8 8.5 9.2 6.8 14.5-1.2 3.5-4.3 4.8-6.8 4.8s-5.6-1.3-6.8-4.8C5.5 12.4 8.5 7 14 3.2z" fill="#ea580c" stroke="#fde047" stroke-width="1"/><path d="M14 6.5V25M14 13l3.6-2.2M14 16.5l-3.6-2.2" stroke="#fef08a" stroke-width="1.3" stroke-linecap="round"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="56" cy="14" r="2" fill="#fb923c" opacity="0.4"><animate attributeName="cy" values="8;48;8" dur="4.8s" repeatCount="indefinite"/></circle><circle cx="190" cy="36" r="1.8" fill="#ef4444" opacity="0.45"><animate attributeName="cy" values="46;10;46" dur="4.2s" repeatCount="indefinite"/></circle></svg>`,
    },
    new_year: {
      cls: 'fx-shimmer',
      anim: 'haFxPulse 2s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><path d="M14 2.5l2.4 7.3L24 12l-7.6 2.2L14 21.5l-2.4-7.3L4 12l7.6-2.2z" fill="#fde047" stroke="#f59e0b" stroke-width="1"/><circle cx="21" cy="6.5" r="1.6" fill="#38bdf8"><animate attributeName="r" values="1;2.2;1" dur="1.4s" repeatCount="indefinite"/></circle><circle cx="6.5" cy="20.5" r="1.5" fill="#c084fc"><animate attributeName="r" values="2;0.9;2" dur="1.6s" repeatCount="indefinite"/></circle></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="42" cy="16" r="1.8" fill="#fde047"><animate attributeName="opacity" values="0.1;1;0.1" dur="1.5s" repeatCount="indefinite"/></circle><circle cx="136" cy="40" r="1.5" fill="#e2e8f0"><animate attributeName="opacity" values="0.9;0.1;0.9" dur="1.8s" repeatCount="indefinite"/></circle><circle cx="204" cy="18" r="1.9" fill="#fbbf24"><animate attributeName="opacity" values="0.2;1;0.2" dur="1.3s" repeatCount="indefinite"/></circle></svg>`,
    },
    valentines: {
      cls: 'fx-shimmer',
      anim: 'haFxBeat 1.5s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><path d="M14 23.5S4.5 17.6 4.5 10.8A5.2 5.2 0 0 1 14 7.7a5.2 5.2 0 0 1 9.5 3.1c0 6.8-9.5 12.7-9.5 12.7z" fill="#f43f5e" stroke="#fda4af" stroke-width="1.1"/><path d="M9 10.5a2 2 0 0 1 2.2-1.8" fill="none" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round" opacity="0.7"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="50" cy="20" r="2" fill="#fb7185"><animate attributeName="opacity" values="0.2;0.85;0.2" dur="1.7s" repeatCount="indefinite"/></circle><circle cx="196" cy="34" r="1.8" fill="#f472b6"><animate attributeName="opacity" values="0.85;0.2;0.85" dur="1.9s" repeatCount="indefinite"/></circle></svg>`,
    },
    st_patricks: {
      cls: 'fx-shimmer',
      anim: 'haFxSway 2.6s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><circle cx="14" cy="9.2" r="4.3" fill="#22c55e" stroke="#86efac" stroke-width="0.9"/><circle cx="9.6" cy="15.2" r="4.3" fill="#16a34a" stroke="#86efac" stroke-width="0.9"/><circle cx="18.4" cy="15.2" r="4.3" fill="#16a34a" stroke="#86efac" stroke-width="0.9"/><path d="M14 15.5c0 4 1.4 7 3.5 8.5" fill="none" stroke="#4ade80" stroke-width="2.1" stroke-linecap="round"/><circle cx="14" cy="13.5" r="1.6" fill="#fde047"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="46" cy="16" r="1.8" fill="#4ade80"><animate attributeName="opacity" values="0.2;0.9;0.2" dur="2s" repeatCount="indefinite"/></circle><circle cx="198" cy="38" r="2" fill="#facc15"><animate attributeName="opacity" values="0.9;0.2;0.9" dur="1.7s" repeatCount="indefinite"/></circle></svg>`,
    },
    easter: {
      cls: 'fx-shimmer',
      anim: 'haFxBob 2.2s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><ellipse cx="14" cy="15" rx="7.2" ry="9.5" fill="#c084fc" stroke="#f5d0fe" stroke-width="1.1"/><path d="M7.2 14.2l2.3-1.8 2.3 1.8 2.2-1.8 2.2 1.8 2.3-1.8 2.3 1.8" fill="none" stroke="#fde047" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 18.8h12" stroke="#6ee7b7" stroke-width="2" stroke-linecap="round"/><circle cx="14" cy="9.5" r="1.5" fill="#f472b6"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="44" cy="14" r="1.8" fill="#f472b6"><animate attributeName="opacity" values="0.2;0.85;0.2" dur="2.1s" repeatCount="indefinite"/></circle><circle cx="198" cy="34" r="1.8" fill="#6ee7b7"><animate attributeName="opacity" values="0.85;0.2;0.85" dur="2.3s" repeatCount="indefinite"/></circle></svg>`,
    },
    earth_day: {
      cls: 'fx-frost',
      anim: 'haFxSpinSlow 18s linear infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><circle cx="14" cy="14" r="9.5" fill="#0284c7" stroke="#7dd3fc" stroke-width="1.2"/><path d="M8.5 10.5c1.8-2 4.8-2.4 6.2-1 1.2 1.2.2 3.1-1.2 3.8-1.5.8-1.4 2.6-.2 3.6 1 .9.4 3-1.6 2.8-2.4-.3-4.6-3.4-4.2-6.2.1-1 .4-2.2 1-3z" fill="#22c55e"/><path d="M17.5 11.2c1.6-.6 3.5.4 4.2 2.2.7 1.8-.3 4.2-2.2 4.8-1.4.4-2.5-.6-2.4-2 .1-1.3-.8-1.9-.9-3-.1-1 .4-1.6 1.3-2z" fill="#4ade80"/><circle cx="11" cy="9.5" r="1.3" fill="#ffffff" opacity="0.35"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="46" cy="16" r="1.8" fill="#4ade80"><animate attributeName="opacity" values="0.2;0.9;0.2" dur="2.2s" repeatCount="indefinite"/></circle><circle cx="196" cy="36" r="1.8" fill="#38bdf8"><animate attributeName="opacity" values="0.9;0.2;0.9" dur="2.5s" repeatCount="indefinite"/></circle></svg>`,
    },
    teacher_day: {
      cls: 'fx-warm',
      anim: 'haFxBob 2.3s ease-in-out infinite',
      rightAnim: 'haFxSway 2.7s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="23" height="23"><path d="M14 8.5c-1.8-2.4-6.8-2.2-8.2 2-1.4 4.3.9 10.8 4.8 12.6 1.5.7 2.4-.2 3.4-.2s1.9.9 3.4.2c3.9-1.8 6.2-8.3 4.8-12.6-1.4-4.2-6.4-4.4-8.2-2z" fill="#ef4444" stroke="#fca5a5" stroke-width="0.9"/><path d="M14 8.5c0-2.5 1.1-4.2 2.6-4.8" fill="none" stroke="#92400e" stroke-width="1.8" stroke-linecap="round"/><path d="M14.4 6.5c2.2-1.8 4.8-1.5 5.4.6-1.9 1.6-4.4 1.3-5.4-.6z" fill="#22c55e"/><path d="M9.2 12.2c.4-1.4 1.3-2.4 2.4-2.8" fill="none" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round" opacity="0.65"/></svg>`,
      rightSvg: `<svg viewBox="0 0 28 28" width="23" height="23"><polygon points="14,3.5 16.9,10 24,10.7 18.6,15.4 20.2,22.4 14,18.7 7.8,22.4 9.4,15.4 4,10.7 11.1,10" fill="#fbbf24" stroke="#fef08a" stroke-width="1" stroke-linejoin="round"/><circle cx="14" cy="13.5" r="2.2" fill="#fef08a"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="44" cy="14" r="1.8" fill="#fbbf24"><animate attributeName="opacity" values="0.2;0.9;0.2" dur="1.8s" repeatCount="indefinite"/></circle><circle cx="196" cy="38" r="1.8" fill="#ef4444"><animate attributeName="opacity" values="0.9;0.2;0.9" dur="2.1s" repeatCount="indefinite"/></circle></svg>`,
    },
    mothers_day: {
      cls: 'fx-shimmer',
      anim: 'haFxSway 2.8s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><path d="M14 14v10M14 17l-4.5-4M14 17l4.5-4" stroke="#4ade80" stroke-width="1.8" stroke-linecap="round"/><circle cx="14" cy="9.5" r="4.2" fill="#f472b6" stroke="#fbcfe8" stroke-width="0.9"/><circle cx="8.6" cy="12" r="3.4" fill="#c084fc" stroke="#f5d0fe" stroke-width="0.8"/><circle cx="19.4" cy="12" r="3.4" fill="#fb7185" stroke="#fecdd3" stroke-width="0.8"/><circle cx="14" cy="9.5" r="1.5" fill="#fde047"/><path d="M10.5 20.5c2.2 1.2 4.8 1.2 7 0" fill="none" stroke="#fbbf24" stroke-width="2" stroke-linecap="round"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="48" cy="16" r="2" fill="#f472b6"><animate attributeName="opacity" values="0.2;0.9;0.2" dur="2s" repeatCount="indefinite"/></circle><circle cx="196" cy="36" r="1.8" fill="#fde047"><animate attributeName="opacity" values="0.9;0.2;0.9" dur="2.2s" repeatCount="indefinite"/></circle></svg>`,
    },
    memorial_day: {
      cls: 'fx-shimmer',
      anim: 'haFxPulse 2.4s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><circle cx="10.8" cy="12" r="4.2" fill="#dc2626"/><circle cx="17.2" cy="12" r="4.2" fill="#dc2626"/><circle cx="10.8" cy="17.2" r="4.2" fill="#b91c1c"/><circle cx="17.2" cy="17.2" r="4.2" fill="#b91c1c"/><circle cx="14" cy="14.6" r="3.1" fill="#0f172a" stroke="#fde047" stroke-width="1"/><polygon points="21.5,3.5 22.6,6.1 25.4,6.4 23.3,8.2 23.9,10.9 21.5,9.5 19.1,10.9 19.7,8.2 17.6,6.4 20.4,6.1" fill="#f8fafc"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="44" cy="14" r="1.7" fill="#f8fafc"><animate attributeName="opacity" values="0.2;0.95;0.2" dur="2s" repeatCount="indefinite"/></circle><circle cx="140" cy="40" r="1.6" fill="#60a5fa"><animate attributeName="opacity" values="0.85;0.2;0.85" dur="2.3s" repeatCount="indefinite"/></circle><circle cx="204" cy="18" r="1.8" fill="#ef4444"><animate attributeName="opacity" values="0.2;0.9;0.2" dur="1.9s" repeatCount="indefinite"/></circle></svg>`,
    },
    fathers_day: {
      cls: 'fx-frost',
      anim: 'haFxSway 2.9s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><polygon points="10.5,4 17.5,4 16,8.5 12,8.5" fill="#0284c7" stroke="#bae6fd" stroke-width="0.9"/><polygon points="12,8.5 16,8.5 18.2,19.5 14,24.5 9.8,19.5" fill="#38bdf8" stroke="#e0f2fe" stroke-width="0.9" stroke-linejoin="round"/><path d="M11.2 13.5l5.4-2M10.6 17.5l6.6-2.4" stroke="#f59e0b" stroke-width="1.6" stroke-linecap="round"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="48" cy="16" r="1.8" fill="#38bdf8"><animate attributeName="opacity" values="0.2;0.9;0.2" dur="2.2s" repeatCount="indefinite"/></circle><circle cx="196" cy="36" r="1.8" fill="#f59e0b"><animate attributeName="opacity" values="0.9;0.2;0.9" dur="2.5s" repeatCount="indefinite"/></circle></svg>`,
    },
    july4: {
      cls: 'fx-shimmer',
      anim: 'haFxPulse 1.9s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><polygon points="14,3 17,10.2 24.8,10.8 18.8,15.8 20.6,23.4 14,19.3 7.4,23.4 9.2,15.8 3.2,10.8 11,10.2" fill="#ef4444" stroke="#ffffff" stroke-width="1.2" stroke-linejoin="round"/><polygon points="14,7.5 15.6,11.6 20,12 16.6,14.8 17.6,19 14,16.8 10.4,19 11.4,14.8 8,12 12.4,11.6" fill="#3b82f6"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="40" cy="16" r="1.8" fill="#ef4444"><animate attributeName="opacity" values="0.2;1;0.2" dur="1.4s" repeatCount="indefinite"/></circle><circle cx="134" cy="40" r="1.8" fill="#ffffff"><animate attributeName="opacity" values="0.9;0.2;0.9" dur="1.7s" repeatCount="indefinite"/></circle><circle cx="204" cy="16" r="1.8" fill="#60a5fa"><animate attributeName="opacity" values="0.2;1;0.2" dur="1.5s" repeatCount="indefinite"/></circle></svg>`,
    },
    birthday: {
      cls: 'fx-shimmer',
      anim: 'haFxBob 2.1s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><ellipse cx="11.5" cy="11.2" rx="5.5" ry="6.8" fill="#ec4899" stroke="#fbcfe8" stroke-width="1"/><ellipse cx="18.2" cy="12.5" rx="4.6" ry="5.8" fill="#38bdf8" stroke="#bae6fd" stroke-width="1"/><path d="M11.5 18.2c0 3 1 5.2 0 7.2M18.2 18.5c0 2.5-1 4.5 0 6.5" fill="none" stroke="#fde047" stroke-width="1.3" stroke-linecap="round"/><circle cx="9.6" cy="9" r="1.3" fill="#ffffff" opacity="0.65"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><rect x="36" y="14" width="4" height="4" rx="1" fill="#facc15" transform="rotate(20 38 16)"><animate attributeName="opacity" values="0.2;1;0.2" dur="1.6s" repeatCount="indefinite"/></rect><rect x="196" y="34" width="4" height="4" rx="1" fill="#f472b6" transform="rotate(-18 198 36)"><animate attributeName="opacity" values="1;0.2;1" dur="1.8s" repeatCount="indefinite"/></rect></svg>`,
    },
    cyberpunk: {
      cls: 'fx-cyber',
      anim: 'haFxPulse 1.7s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><circle cx="14" cy="14" r="9.5" fill="#1e0a3c" stroke="#22d3ee" stroke-width="1.5"/><path d="M15.2 5.8L9 15h4.8l-1 7.2L19 13h-4.8z" fill="#f472b6" stroke="#fde047" stroke-width="0.9" stroke-linejoin="round"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><line x1="0" y1="18" x2="240" y2="18" stroke="#22d3ee" stroke-width="0.8" opacity="0.22"><animate attributeName="y1" values="4;52;4" dur="3.5s" repeatCount="indefinite"/><animate attributeName="y2" values="4;52;4" dur="3.5s" repeatCount="indefinite"/></line></svg>`,
    },
    galaxy: {
      cls: 'fx-shimmer',
      anim: 'haFxBob 3.4s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><circle cx="14" cy="14" r="5.5" fill="#818cf8" stroke="#e0e7ff" stroke-width="1"/><ellipse cx="14" cy="14" rx="11.2" ry="3.4" fill="none" stroke="#c084fc" stroke-width="1.7" transform="rotate(-24 14 14)"/><circle cx="22.5" cy="7.2" r="1.4" fill="#fde047"><animate attributeName="opacity" values="0.3;1;0.3" dur="1.5s" repeatCount="indefinite"/></circle><circle cx="6" cy="21" r="1.2" fill="#38bdf8"><animate attributeName="opacity" values="1;0.2;1" dur="1.9s" repeatCount="indefinite"/></circle></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="36" cy="12" r="1.4" fill="#ffffff"><animate attributeName="opacity" values="0.2;1;0.2" dur="2.1s" repeatCount="indefinite"/></circle><circle cx="122" cy="44" r="1.2" fill="#c084fc"><animate attributeName="opacity" values="0.9;0.2;0.9" dur="1.8s" repeatCount="indefinite"/></circle><circle cx="208" cy="14" r="1.6" fill="#38bdf8"><animate attributeName="opacity" values="0.2;1;0.2" dur="2.5s" repeatCount="indefinite"/></circle></svg>`,
    },
    ocean: {
      cls: 'fx-frost',
      anim: 'haFxBob 2.8s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><circle cx="11" cy="16.5" r="5.5" fill="rgba(45,212,191,0.22)" stroke="#2dd4bf" stroke-width="1.6"/><circle cx="9.2" cy="14.5" r="1.3" fill="#ffffff" opacity="0.7"/><circle cx="19" cy="10.5" r="3.4" fill="rgba(56,189,248,0.24)" stroke="#38bdf8" stroke-width="1.4"/><circle cx="18.2" cy="9.4" r="0.9" fill="#ffffff" opacity="0.75"/><circle cx="15" cy="5.5" r="1.6" fill="#67e8f9" opacity="0.75"><animate attributeName="cy" values="8;4;8" dur="2.4s" repeatCount="indefinite"/></circle></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="46" cy="42" r="2.2" fill="none" stroke="#2dd4bf" stroke-width="1" opacity="0.5"><animate attributeName="cy" values="52;6" dur="4.2s" repeatCount="indefinite"/></circle><circle cx="188" cy="36" r="1.8" fill="none" stroke="#38bdf8" stroke-width="1" opacity="0.5"><animate attributeName="cy" values="54;4" dur="3.6s" repeatCount="indefinite"/></circle></svg>`,
    },
    arcade: {
      cls: 'fx-cyber',
      anim: 'haFxBob 1.6s steps(2, end) infinite',
      svg: `<svg viewBox="0 0 24 24" width="23" height="23"><path d="M6 5h2v2H6zM16 5h2v2h-2zM8 7h2v2H8zM14 7h2v2h-2zM6 9h12v2H6zM4 11h4v2H4zM10 11h4v2h-4zM16 11h4v2h-4zM4 13h16v3H4zM4 16h2v3H4zM18 16h2v3h-2zM8 16h2v2H8zM14 16h2v2h-2z" fill="#34d399"/><rect x="8" y="11" width="2" height="2" fill="#0f172a"/><rect x="14" y="11" width="2" height="2" fill="#0f172a"/><rect x="11" y="2.5" width="2" height="2" fill="#a855f7"><animate attributeName="opacity" values="1;0.2;1" dur="0.8s" repeatCount="indefinite"/></rect></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><rect x="40" y="14" width="3" height="3" fill="#34d399"><animate attributeName="opacity" values="0.2;0.9;0.2" dur="1.2s" repeatCount="indefinite"/></rect><rect x="200" y="34" width="3" height="3" fill="#a855f7"><animate attributeName="opacity" values="0.9;0.2;0.9" dur="1.4s" repeatCount="indefinite"/></rect></svg>`,
    },
    unicorn: {
      cls: 'fx-shimmer',
      anim: 'haFxBob 2.2s ease-in-out infinite',
      rightAnim: 'haFxSway 2.6s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><polygon points="15.5,2.2 12.6,9.4 17.4,9.8" fill="#fde047" stroke="#f59e0b" stroke-width="0.7" stroke-linejoin="round"/><path d="M8.5 11.2c-2.2 1.2-3.4 3.4-2.8 6.4.4 2.2 1.8 4.4 3.5 5.4" fill="none" stroke="#f472b6" stroke-width="2.4" stroke-linecap="round"/><path d="M7.2 13.8c-1.5 1.4-2.1 3.6-1.4 6.2" fill="none" stroke="#c084fc" stroke-width="2" stroke-linecap="round"/><path d="M6.4 16.5c-.8 1.5-.8 3.2.2 5" fill="none" stroke="#38bdf8" stroke-width="1.6" stroke-linecap="round"/><path d="M10.5 9.2c2.5-1.2 6.2-.8 8.4 1.3 1.8 1.7 3.8 3.2 4.4 5.2.5 1.7-.4 3.4-2.2 3.7-2.2.4-4.2-.6-5.5-1.6l-.8 5.2H9.6l.6-8.6c-.2-1.8-.3-3.6.3-5.2z" fill="#f8fafc" stroke="#e9d5ff" stroke-width="0.9" stroke-linejoin="round"/><path d="M10.8 9.2L9.4 5.4l3.2 2.4z" fill="#fbcfe8" stroke="#f472b6" stroke-width="0.7"/><circle cx="16.4" cy="13.2" r="1.15" fill="#1e1b4b"/><circle cx="16.8" cy="12.8" r="0.38" fill="#ffffff"/><ellipse cx="18.6" cy="15.4" rx="1.2" ry="0.7" fill="#f9a8d4" opacity="0.75"/></svg>`,
      rightSvg: `<svg viewBox="0 0 28 28" width="23" height="23"><path d="M4.5 20a9.5 9.5 0 0 1 19 0" fill="none" stroke="#f472b6" stroke-width="2.3" stroke-linecap="round"/><path d="M7.2 20a6.8 6.8 0 0 1 13.6 0" fill="none" stroke="#fde047" stroke-width="2.2" stroke-linecap="round"/><path d="M9.8 20a4.2 4.2 0 0 1 8.4 0" fill="none" stroke="#38bdf8" stroke-width="2.1" stroke-linecap="round"/><polygon points="21.5,4.2 22.4,6.7 25,7.1 23,8.8 23.6,11.3 21.5,9.9 19.4,11.3 20,8.8 18,7.1 20.6,6.7" fill="#fde047"><animate attributeName="opacity" values="0.45;1;0.45" dur="1.5s" repeatCount="indefinite"/></polygon></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="44" cy="16" r="2" fill="#f472b6"><animate attributeName="opacity" values="0.2;0.95;0.2" dur="1.7s" repeatCount="indefinite"/></circle><circle cx="128" cy="40" r="1.8" fill="#fde047"><animate attributeName="opacity" values="0.95;0.2;0.95" dur="2s" repeatCount="indefinite"/></circle><circle cx="202" cy="16" r="2" fill="#67e8f9"><animate attributeName="opacity" values="0.2;0.95;0.2" dur="1.9s" repeatCount="indefinite"/></circle></svg>`,
    },
    puppies: {
      cls: 'fx-warm',
      anim: 'haFxBob 2.1s ease-in-out infinite',
      rightAnim: 'haFxSway 2.4s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><ellipse cx="6.2" cy="14.2" rx="3.4" ry="6.2" fill="#92400e" stroke="#d97706" stroke-width="0.8" transform="rotate(14 6.2 14.2)"/><ellipse cx="21.8" cy="14.2" rx="3.4" ry="6.2" fill="#92400e" stroke="#d97706" stroke-width="0.8" transform="rotate(-14 21.8 14.2)"/><ellipse cx="14" cy="15.2" rx="7.6" ry="7.2" fill="#f59e0b" stroke="#fde68a" stroke-width="0.9"/><ellipse cx="14" cy="17.8" rx="4.4" ry="3.4" fill="#fef3c7"/><circle cx="10.8" cy="13.4" r="1.35" fill="#1c1917"/><circle cx="17.2" cy="13.4" r="1.35" fill="#1c1917"/><circle cx="11.2" cy="13" r="0.45" fill="#ffffff"/><circle cx="17.6" cy="13" r="0.45" fill="#ffffff"/><ellipse cx="14" cy="16.4" rx="1.8" ry="1.25" fill="#1c1917"/><path d="M12.4 18.6c.8.9 2.4.9 3.2 0" fill="none" stroke="#78350f" stroke-width="1.2" stroke-linecap="round"/><path d="M13.1 19.3c.2 1.6 1.6 1.6 1.8 0" fill="#fb7185"/></svg>`,
      rightSvg: `<svg viewBox="0 0 28 28" width="23" height="23"><circle cx="9.2" cy="10" r="2.3" fill="#fbbf24"/><circle cx="14" cy="7.8" r="2.3" fill="#fbbf24"/><circle cx="18.8" cy="10" r="2.3" fill="#fbbf24"/><circle cx="21.6" cy="14.2" r="2" fill="#fbbf24"/><circle cx="6.4" cy="14.2" r="2" fill="#fbbf24"/><path d="M9.5 16.5c0-2.4 2-4 4.5-4s4.5 1.6 4.5 4c0 2.6-2.1 4.2-4.5 4.2s-4.5-1.6-4.5-4.2z" fill="#f59e0b" stroke="#fef3c7" stroke-width="0.8"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="46" cy="16" r="2" fill="#fbbf24"><animate attributeName="opacity" values="0.2;0.9;0.2" dur="1.9s" repeatCount="indefinite"/></circle><circle cx="196" cy="36" r="2" fill="#38bdf8"><animate attributeName="opacity" values="0.9;0.2;0.9" dur="2.1s" repeatCount="indefinite"/></circle></svg>`,
    },
    default: {
      cls: 'fx-shimmer',
      anim: 'haFxPulse 3s ease-in-out infinite',
      svg: `<svg viewBox="0 0 28 28" width="24" height="24"><path d="M14 4L4.5 12.2v10.3A1.5 1.5 0 0 0 6 24h16a1.5 1.5 0 0 0 1.5-1.5V12.2z" fill="#1e293b" stroke="#38bdf8" stroke-width="1.5" stroke-linejoin="round"/><path d="M14 9v10M14 14l-3.5-3M14 16l3.5-3" stroke="#38bdf8" stroke-width="1.6" stroke-linecap="round"/><circle cx="14" cy="9" r="1.5" fill="#60a5fa"/><circle cx="10.5" cy="11" r="1.3" fill="#34d399"/><circle cx="17.5" cy="13" r="1.3" fill="#a78bfa"/></svg>`,
      bgSvg: `<svg viewBox="0 0 240 56" preserveAspectRatio="none" width="100%" height="100%"><circle cx="48" cy="16" r="1.5" fill="#38bdf8"><animate attributeName="opacity" values="0.15;0.75;0.15" dur="2.8s" repeatCount="indefinite"/></circle><circle cx="198" cy="36" r="1.5" fill="#818cf8"><animate attributeName="opacity" values="0.75;0.15;0.75" dur="3.1s" repeatCount="indefinite"/></circle></svg>`,
    },
  };

  // === Auto-Holiday Calendar Resolution ===

  const BIRTHDAYS_STORAGE_KEY = 'ha_seasonal_birthdays_v1';

  function normalizeBirthdayList(rawList) {
    if (!Array.isArray(rawList)) return [];
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
      const m = String(item || '').trim().match(/^(?:\d{4}[-/])?(\d{1,2})[-/](\d{1,2})$/);
      if (!m) continue;
      const mo = Number.parseInt(m[1], 10);
      const dy = Number.parseInt(m[2], 10);
      if (mo < 1 || mo > 12 || dy < 1 || dy > 31) continue;
      const norm = `${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`;
      if (!seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
    return out.sort((a, b) => a.localeCompare(b));
  }

  function loadStoredBirthdays() {
    try {
      const raw = localStorage.getItem(BIRTHDAYS_STORAGE_KEY);
      if (!raw) return [];
      return normalizeBirthdayList(JSON.parse(raw));
    } catch (_) {
      return [];
    }
  }

  function saveStoredBirthdays(list) {
    try {
      localStorage.setItem(BIRTHDAYS_STORAGE_KEY, JSON.stringify(normalizeBirthdayList(list)));
    } catch (_) {}
  }

  let activeBirthdays = loadStoredBirthdays();

  /**
   * Resolve the active Auto-Holiday theme ID for a given date.
   * Priority order: configured user birthdays -> floating/fixed US holidays -> calendar seasons.
   */
  function resolveAutoThemeId(dateObj = null, birthdays = null) {
    const now = dateObj instanceof Date ? dateObj : new Date();
    const y = now.getFullYear();
    const m = now.getMonth() + 1;
    const d = now.getDate();

    // Configured user birthdays take top priority in Auto mode
    const bdays = Array.isArray(birthdays) ? normalizeBirthdayList(birthdays) : activeBirthdays;
    const todayMmDd = `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (bdays.includes(todayMmDd)) {
      return 'birthday';
    }

    // Dynamic US Holiday date helpers
    const may1Dow = new Date(y, 4, 1).getDay(); // 0=Sun..6=Sat
    const firstFullMayMon = may1Dow === 1 ? 1 : (may1Dow === 0 ? 2 : 9 - may1Dow);
    const teacherDayTue = firstFullMayMon + 1;
    const mothersDaySun = may1Dow === 0 ? 8 : (15 - may1Dow);
    const may31Dow = new Date(y, 4, 31).getDay();
    const memorialDayMon = 31 - ((may31Dow + 6) % 7);
    const jun1Dow = new Date(y, 5, 1).getDay();
    const fathersDaySun = jun1Dow === 0 ? 15 : (22 - jun1Dow);

    if (m === 11 && d >= 10 && d <= 12) return 'veterans_day';
    if (m === 11) return 'thanksgiving';
    if (m === 12 && d <= 27) return 'christmas';
    if ((m === 12 && d >= 28) || (m === 1 && d <= 3)) return 'new_year';
    if (m === 1 || (m === 2 && d <= 7) || (m === 2 && d >= 16)) return 'winter';
    if (m === 2 && d >= 8 && d <= 15) return 'valentines';
    if (m === 3 && d >= 10 && d <= 20) return 'st_patricks';
    if (m === 4 && d >= 21 && d <= 23) return 'earth_day';
    if (m === 4 || (m === 3 && d > 20)) return 'easter';
    if (m === 5 && d >= teacherDayTue - 1 && d <= teacherDayTue + 1) return 'teacher_day';
    if (m === 5 && d >= mothersDaySun - 1 && d <= mothersDaySun) return 'mothers_day';
    if (m === 5 && d >= memorialDayMon - 2 && d <= memorialDayMon) return 'memorial_day';
    if (m === 5) return 'spring';
    if (m === 6 && d >= fathersDaySun - 1 && d <= fathersDaySun) return 'fathers_day';
    if (m === 7 && d <= 7) return 'july4';
    if (m === 6 || m === 7 || m === 8) return 'summer';
    if (m === 9) return 'autumn';
    if (m === 10) return 'halloween';
    return 'default';
  }

  // === Color, Version & Per-User Storage Helpers ===

  /** Extract a solid `#rrggbb` color from CSS gradients/rgba strings for iOS status bar & HA root tokens. */
  function extractSolidHex(cssStr, fallback = '#0f172a') {
    const m = String(cssStr || '').match(/#[0-9a-fA-F]{6}\b/);
    if (m) return m[0];
    const rgb = String(cssStr || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (rgb) {
      const toHex = (n) => Math.max(0, Math.min(255, Number.parseInt(n, 10) || 0)).toString(16).padStart(2, '0');
      return `#${toHex(rgb[1])}${toHex(rgb[2])}${toHex(rgb[3])}`;
    }
    return fallback;
  }

  function extractVer(url) {
    const m = String(url || '').match(/[?&]v=(\d+)/);
    return m ? Number.parseInt(m[1], 10) : 0;
  }

  /** Normalize an HA user ID, rejecting generic sentinel values to prevent cross-user cache bleed. */
  function sanitizeUserId(rawId) {
    const cleaned = String(rawId || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 64);
    if (!cleaned || cleaned === 'default' || cleaned === 'global' || cleaned === 'null' || cleaned === 'undefined') {
      return '';
    }
    return cleaned;
  }

  function resolveCurrentUser() {
    try {
      if (window.HubAccess && typeof window.HubAccess.getCurrentUser === 'function') {
        const u = window.HubAccess.getCurrentUser();
        if (u && u.id) {
          const id = sanitizeUserId(u.id);
          if (id) return { id, name: String(u.name || '').trim() };
        }
      }
    } catch (_) {}
    try {
      const ha = document.querySelector('home-assistant');
      const u = ha && ha.hass && ha.hass.user;
      if (u && u.id) {
        const id = sanitizeUserId(u.id);
        if (id) return { id, name: String(u.name || '').trim() };
      }
    } catch (_) {}
    return null;
  }

  function getStorageKeys(userId) {
    const uid = sanitizeUserId(userId);
    if (uid) {
      return {
        theme: `ha_seasonal_theme_u_${uid}`,
        garland: `ha_seasonal_garland_u_${uid}`,
        particles: `ha_seasonal_particles_u_${uid}`,
      };
    }
    return null;
  }

  function loadStoredConfig(userId = '') {
    try {
      const uid = sanitizeUserId(userId) || sanitizeUserId(localStorage.getItem('ha_seasonal_last_uid'));
      const keys = getStorageKeys(uid);
      if (keys && localStorage.getItem(keys.theme) !== null) {
        return {
          theme: localStorage.getItem(keys.theme) || 'auto',
          garland: localStorage.getItem(keys.garland) !== '0',
          particles: localStorage.getItem(keys.particles) !== '0',
        };
      }
      return { theme: 'auto', garland: true, particles: true };
    } catch (_) {
      return { theme: 'auto', garland: true, particles: true };
    }
  }

  function saveStoredConfig(cfg, userId = '') {
    try {
      const uid = sanitizeUserId(userId);
      const keys = getStorageKeys(uid);
      if (!keys) return;
      localStorage.setItem('ha_seasonal_last_uid', uid);
      localStorage.setItem(keys.theme, cfg.theme);
      localStorage.setItem(keys.garland, cfg.garland ? '1' : '0');
      localStorage.setItem(keys.particles, cfg.particles ? '1' : '0');
    } catch (_) {}
  }

  function buildTokens(t) {
    const isMatrix = t.id === 'code';
    return {
      '--ht-bg-grad': t.bgGradient,
      '--ht-header-bg': t.headerBg,
      '--ht-card-bg': t.cardBg,
      '--ht-card-border': t.cardBorder,
      '--ht-accent': t.accentPrimary,
      '--ht-accent-2': t.accentSecondary,
      '--ht-accent-grad': t.accentGradient,
      '--ht-accent-glow': t.accentGlow,
      '--ht-title-color': isMatrix ? '#86efac' : '#f8fafc',
      '--ht-font-body': isMatrix
        ? "'SF Mono', 'JetBrains Mono', Consolas, monospace"
        : "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', sans-serif",
    };
  }

  // === Reactive HubThemeStore ===

  /**
   * Central reactive store managing per-user theme config, `--ht-*` root token publication,
   * subscriber fan-out, backend `theme_hub` sync, and midnight auto-holiday rollover.
   */
  class HubThemeStore {
    constructor() {
      const initialUser = resolveCurrentUser();
      this._userId = initialUser ? initialUser.id : '';
      this._userName = initialUser ? initialUser.name : '';
      this._userResolved = Boolean(this._userId);
      // Monotonic counter incremented on local mutations so stale in-flight polls cannot overwrite user edits
      this._mutationSeq = 0;
      this._config = loadStoredConfig(this._userId);
      this._birthdays = loadStoredBirthdays();
      activeBirthdays = this._birthdays;
      this._serverResources = {};
      this._subscribers = new Set();
      this._resourceListeners = new Set();
      this._lastAutoDayKey = '';
      this._publishRootTokens();
      this._startLifecycle();
    }

    _refreshUserIdentity() {
      const u = resolveCurrentUser();
      if (!u || !u.id) return false;
      const changedId = u.id !== this._userId;
      const changedName = u.name !== this._userName;
      this._userId = u.id;
      this._userName = u.name;
      this._userResolved = true;
      if (changedId) {
        const cached = loadStoredConfig(this._userId);
        const cfgChanged =
          cached.theme !== this._config.theme ||
          cached.garland !== this._config.garland ||
          cached.particles !== this._config.particles;
        this._config = cached;
        if (cfgChanged) {
          this._notify('user-switch');
        }
      } else if (changedName) {
        this._notify('user-info');
      }
      return changedId;
    }

    getCurrentUser() {
      this._refreshUserIdentity();
      return this._userId ? { id: this._userId, name: this._userName } : null;
    }

    getConfig() {
      return { ...this._config };
    }

    getTheme(themeId) {
      return THEMES[themeId] || THEMES.default;
    }

    getBirthdays() {
      return this._birthdays.slice();
    }

    getEffectiveTheme() {
      const tid = this._config.theme === 'auto' ? resolveAutoThemeId(null, this._birthdays) : this._config.theme;
      return THEMES[tid] || THEMES.default;
    }

    getBrandFx(themeId = null) {
      const id = themeId || this.getEffectiveTheme().id;
      return THEME_BRAND_FX[id] || THEME_BRAND_FX.default;
    }

    getServerResources() {
      return { ...this._serverResources };
    }

    getSnapshot() {
      const autoId = resolveAutoThemeId(null, this._birthdays);
      const autoTheme = THEMES[autoId] || THEMES.default;
      const theme = this._config.theme === 'auto' ? autoTheme : (THEMES[this._config.theme] || THEMES.default);
      const brandFx = THEME_BRAND_FX[theme.id] || THEME_BRAND_FX.default;
      const tokens = buildTokens(theme);
      return {
        version: HUB_THEME_VER,
        userId: this._userId || '',
        userName: this._userName || '',
        config: { ...this._config },
        birthdays: this._birthdays.slice(),
        theme,
        autoTheme,
        brandFx,
        isMatrix: theme.id === 'code',
        solidHeader: extractSolidHex(theme.headerBg, '#0f172a'),
        solidBg: extractSolidHex(theme.bgGradient, '#090d16'),
        solidCard: extractSolidHex(theme.cardBg, '#141b2d'),
        tokens,
        resources: { ...this._serverResources },
      };
    }

    /** Diff-write `data-ht-theme` and `--ht-*` tokens on `:root` to avoid redundant style recalculations. */
    _publishRootTokens(snap = null) {
      const s = snap || this.getSnapshot();
      const root = document.documentElement;
      if (!root) return s;
      if (root.dataset.htTheme !== s.theme.id) {
        root.dataset.htTheme = s.theme.id;
      }
      for (const [k, v] of Object.entries(s.tokens)) {
        if (root.style.getPropertyValue(k) !== v) {
          root.style.setProperty(k, v);
        }
      }
      return s;
    }

    _notify(reason = 'update') {
      const snap = this._publishRootTokens();
      for (const fn of this._subscribers) {
        try {
          fn(snap, reason);
        } catch (_) {}
      }
      try {
        window.dispatchEvent(new CustomEvent('hub-theme-change', { detail: snap }));
      } catch (_) {}
      return snap;
    }

    _notifyResources(resMap) {
      for (const fn of this._resourceListeners) {
        try {
          fn(resMap);
        } catch (_) {}
      }
      try {
        window.dispatchEvent(new CustomEvent('hub-resources-update', { detail: { ...resMap } }));
      } catch (_) {}
    }

    subscribe(listener, { immediate = true } = {}) {
      if (typeof listener !== 'function') return () => {};
      this._subscribers.add(listener);
      if (immediate) {
        try {
          listener(this.getSnapshot(), 'init');
        } catch (_) {}
      }
      return () => {
        this._subscribers.delete(listener);
      };
    }

    onResources(listener, { immediate = false } = {}) {
      if (typeof listener !== 'function') return () => {};
      this._resourceListeners.add(listener);
      if (immediate && Object.keys(this._serverResources).length > 0) {
        try {
          listener({ ...this._serverResources });
        } catch (_) {}
      }
      return () => {
        this._resourceListeners.delete(listener);
      };
    }

    async setConfig(partial = {}) {
      this._refreshUserIdentity();
      this._mutationSeq += 1;
      const next = {
        theme: partial.theme !== undefined ? String(partial.theme || 'auto') : this._config.theme,
        garland: partial.garland !== undefined ? Boolean(partial.garland) : this._config.garland,
        particles: partial.particles !== undefined ? Boolean(partial.particles) : this._config.particles,
      };
      this._config = next;
      saveStoredConfig(next, this._userId);
      this._notify('set');
      try {
        const themeParams = {
          cmd: 'set',
          theme: next.theme,
          garland: next.garland ? '1' : '0',
          particles: next.particles ? '1' : '0',
        };
        if (this._userId) {
          themeParams.user_id = this._userId;
          if (this._userName) themeParams.user_name = this._userName;
        }
        if (window.HubApi && typeof window.HubApi.get === 'function') {
          await window.HubApi.get('theme_hub', themeParams);
        } else {
          const params = new URLSearchParams({ action: 'theme_hub', ...themeParams });
          await fetch(`/api/home_hub/status?${params.toString()}`);
        }
      } catch (_) {
        // ignore network hiccup; local state stays applied
      }
    }

    _ensureCompanionCoreLoaded(resMap) {
      // Seamless in-place upgrade for already-open tabs upgrading from monolithic v<=139
      const companions = [
        ['hub-sidebar.js', '__hubSidebarVer'],
        ['hub-shell.js', '__hubShellVer'],
        ['hub-privacy.js', '__hubPrivacyVer'],
        ['hub-settings-ui.js', '__hubSettingsUiVer'],
      ];
      for (const [fname, verKey] of companions) {
        const u = resMap[fname];
        const v = extractVer(u);
        if (u && v > (window[verKey] || 0) && !window[`__bootCore_${fname}_${v}`]) {
          window[`__bootCore_${fname}_${v}`] = true;
          import(u).catch(() => {
            window[`__bootCore_${fname}_${v}`] = false;
          });
        }
      }
    }

    async syncFromServer({ resourcesOnly = false } = {}) {
      this._refreshUserIdentity();
      const reqUserId = this._userId;
      const reqSeq = this._mutationSeq;
      try {
        const statusParams = { cmd: 'status' };
        if (reqUserId) {
          statusParams.user_id = reqUserId;
          if (this._userName) statusParams.user_name = this._userName;
        }
        let json = null;
        if (window.HubApi && typeof window.HubApi.get === 'function') {
          json = await window.HubApi.get('theme_hub', statusParams);
        } else {
          const qs = new URLSearchParams({ action: 'theme_hub', ...statusParams, _t: String(Date.now()) });
          const resp = await fetch(`/api/home_hub/status?${qs.toString()}`);
          if (!resp.ok) return null;
          json = await resp.json();
        }
        if (json && json.resources && typeof json.resources === 'object') {
          this._serverResources = { ...json.resources };
          this._ensureCompanionCoreLoaded(this._serverResources);
          this._notifyResources(this._serverResources);
        }
        if (resourcesOnly) return json;

        // Ignore stale response if a local change happened or the active HA user changed mid-flight
        if (reqSeq !== this._mutationSeq) return json;
        if (reqUserId !== this._userId) return json;

        // Do not overwrite local state with un-scoped "default" while still waiting for hass.user
        const respScope = json && json.scope ? String(json.scope) : 'default';
        if (!reqUserId && !this._userResolved) {
          return json;
        }
        if (reqUserId && respScope === 'user' && json.user_id && sanitizeUserId(json.user_id) !== reqUserId) {
          return json;
        }

        if (json && json.ok && json.theme_config) {
          const tc = json.theme_config;
          const next = {
            theme: tc.theme || 'auto',
            garland: Boolean(tc.garland),
            particles: Boolean(tc.particles),
          };
          const nextBirthdays = Array.isArray(tc.birthdays)
            ? normalizeBirthdayList(tc.birthdays)
            : this._birthdays;
          const changed =
            next.theme !== this._config.theme ||
            next.garland !== this._config.garland ||
            next.particles !== this._config.particles;
          const birthdaysChanged = JSON.stringify(nextBirthdays) !== JSON.stringify(this._birthdays);
          this._config = next;
          this._birthdays = nextBirthdays;
          activeBirthdays = nextBirthdays;
          saveStoredConfig(next, this._userId);
          saveStoredBirthdays(nextBirthdays);
          if (changed || birthdaysChanged) {
            this._notify('server-sync');
          }
        }
        return json;
      } catch (_) {
        return null;
      }
    }

    _checkAutoDayRollover() {
      const now = new Date();
      const dayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
      if (this._lastAutoDayKey && this._lastAutoDayKey !== dayKey && this._config.theme === 'auto') {
        this._lastAutoDayKey = dayKey;
        this._notify('day-rollover');
      } else {
        this._lastAutoDayKey = dayKey;
      }
    }

    /**
     * Start background sync loops: wait up to ~8s for `hass.user` to hydrate before applying
     * server theme config (while fetching resource versions immediately), then poll every 30s
     * and check for midnight Auto-Holiday rollovers every 60s.
     */
    _startLifecycle() {
      this._checkAutoDayRollover();
      if (this._userId) {
        void this.syncFromServer();
      } else {
        // Fetch resource versions immediately without applying un-scoped theme_config yet
        void this.syncFromServer({ resourcesOnly: true });
        let attempts = 0;
        const userBootTimer = setInterval(() => {
          attempts += 1;
          if (this._refreshUserIdentity() || this._userId) {
            clearInterval(userBootTimer);
            void this.syncFromServer();
          } else if (attempts >= 32) {
            // ~8 seconds elapsed without an HA user (e.g. unauthenticated preview); allow fallback sync
            clearInterval(userBootTimer);
            this._userResolved = true;
            void this.syncFromServer();
          }
        }, 250);
        window.__haSeasonalTimers.push(userBootTimer);
      }
      window.__haSeasonalTimers.push(setInterval(() => this.syncFromServer(), 30000));
      window.__haSeasonalTimers.push(setInterval(() => this._checkAutoDayRollover(), 60000));
    }
  }

  // === Global API & Legacy Compatibility Facade ===

  const store = new HubThemeStore();

  const HubTheme = Object.freeze({
    VERSION: HUB_THEME_VER,
    THEMES,
    THEME_CATEGORIES,
    THEME_BRAND_FX,
    resolveAutoThemeId,
    extractSolidHex,
    getCurrentUser: () => store.getCurrentUser(),
    getConfig: () => store.getConfig(),
    getBirthdays: () => store.getBirthdays(),
    getTheme: (id) => store.getTheme(id),
    getEffectiveTheme: () => store.getEffectiveTheme(),
    getBrandFx: (id) => store.getBrandFx(id),
    getSnapshot: () => store.getSnapshot(),
    getServerResources: () => store.getServerResources(),
    setConfig: (partial) => store.setConfig(partial),
    syncFromServer: () => store.syncFromServer(),
    subscribe: (fn, opts) => store.subscribe(fn, opts),
    onResources: (fn, opts) => store.onResources(fn, opts),
  });

  window.HubTheme = HubTheme;

  // Backward-compatible facade for any legacy caller referencing window.__haSeasonalThemeManager
  window.__haSeasonalThemeManager = {
    getEffectiveTheme: () => store.getEffectiveTheme(),
    getBrandFx: (id) => store.getBrandFx(id),
    getSnapshot: () => store.getSnapshot(),
    setThemeConfig: (partial) => store.setConfig(partial),
    syncFromServer: () => store.syncFromServer(),
    openModal: () => window.HubSettingsUI && window.HubSettingsUI.openModal && window.HubSettingsUI.openModal(),
    closeModal: () => window.HubSettingsUI && window.HubSettingsUI.closeModal && window.HubSettingsUI.closeModal(),
    applyThemeEverywhere: () => {
      const snap = store.getSnapshot();
      if (window.HubSidebar && window.HubSidebar.applyTheme) window.HubSidebar.applyTheme(snap);
      if (window.HubShell && window.HubShell.applyTheme) window.HubShell.applyTheme(snap);
      if (window.HubSettingsUI && window.HubSettingsUI.applyTheme) window.HubSettingsUI.applyTheme(snap);
    },
    openChatAssist: () => window.HubAssist && window.HubAssist.openChat && window.HubAssist.openChat(),
    openVoiceAssist: () => window.HubAssist && window.HubAssist.openVoice && window.HubAssist.openVoice(),
  };

  try {
    window.dispatchEvent(new CustomEvent('hub-theme-ready', { detail: store.getSnapshot() }));
  } catch (_) {}
})();
