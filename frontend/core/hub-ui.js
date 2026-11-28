/**
 * Home Hub — Universal Design System & Shared UI Primitives (hub-ui.js) v1
 *
 * Load-order role: Loaded in `extra_modules` before widgets and dashboards.
 * `ha-modal-core.js` reads `window.HubUI.MODAL_CSS` lazily on modal open so both
 * top-layer portals and dashboard Shadow DOM cards share identical theme-aware
 * (`--ht-*`) visual primitives (`window.HubUI`).
 *
 * Single source of truth for shared Shadow DOM base resets, design tokens,
 * glassmorphic surfaces, buttons, pills/badges, tabs, KPIs, sliders, form
 * controls, scroll strips, and modal UI primitives (`window.HubUI`).
 */
(() => {
  const HUB_UI_VER = 1;
  if ((window.__hubUiVer || 0) >= HUB_UI_VER && window.HubUI) {
    return;
  }
  window.__hubUiVer = HUB_UI_VER;

  // ===========================================================================
  // 1. Shared Component Primitives CSS (Injected Into Both Cards & Modals)
  // ===========================================================================
  const PRIMITIVES_CSS = `
    .hub-btn {
      appearance: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 8px 13px;
      min-height: 36px;
      border-radius: 11px;
      border: 1px solid var(--hub-border-strong, rgba(148, 163, 184, 0.28));
      background: rgba(255, 255, 255, 0.07);
      color: #f8fafc;
      font-size: 12.5px;
      font-weight: 700;
      line-height: 1.2;
      cursor: pointer;
      white-space: nowrap;
      transition: transform 0.1s ease, background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
    }
    .hub-btn:hover { background: rgba(255, 255, 255, 0.13); }
    .hub-btn:active { transform: scale(0.96); }
    .hub-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .hub-btn.primary {
      background: var(--ht-accent-grad, linear-gradient(135deg, #0ea5e9, #2563eb));
      border-color: var(--ht-accent, #38bdf8);
      box-shadow: 0 4px 16px var(--ht-accent-glow, rgba(56, 189, 248, 0.30));
      color: #ffffff;
    }
    .hub-btn.ok {
      background: rgba(16, 185, 129, 0.22);
      border-color: rgba(52, 211, 153, 0.52);
      color: #a7f3d0;
    }
    .hub-btn.warn {
      background: rgba(245, 158, 11, 0.20);
      border-color: rgba(251, 191, 36, 0.50);
      color: #fde68a;
    }
    .hub-btn.gold {
      background: linear-gradient(135deg, #ca8a04, #eab308);
      border-color: #fef08a;
      color: #0f172a;
    }
    .hub-btn.danger {
      background: rgba(239, 68, 68, 0.20);
      border-color: rgba(248, 113, 113, 0.48);
      color: #fecaca;
    }
    .hub-btn.ghost {
      background: transparent;
      border-color: rgba(148, 163, 184, 0.22);
      color: #cbd5e1;
    }
    .hub-btn.sm { padding: 6px 10px; min-height: 30px; font-size: 11.5px; border-radius: 9px; }
    .hub-btn.xs { padding: 4px 8px; min-height: 26px; font-size: 11px; border-radius: 8px; }
    .hub-btn.full { width: 100%; }
    .hub-btn-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }

    .hub-pill, .hub-badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 800;
      line-height: 1.25;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(148, 163, 184, 0.24);
      color: #e2e8f0;
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }
    .hub-pill.sky, .hub-badge.sky { background: rgba(56, 189, 248, 0.16); border-color: rgba(56, 189, 248, 0.42); color: #bae6fd; }
    .hub-pill.ok, .hub-badge.ok { background: rgba(16, 185, 129, 0.18); border-color: rgba(52, 211, 153, 0.46); color: #a7f3d0; }
    .hub-pill.warn, .hub-badge.warn { background: rgba(245, 158, 11, 0.16); border-color: rgba(251, 191, 36, 0.44); color: #fde68a; }
    .hub-pill.err, .hub-badge.err { background: rgba(239, 68, 68, 0.18); border-color: rgba(248, 113, 113, 0.48); color: #fecaca; }
    .hub-pill.purple, .hub-badge.purple { background: rgba(168, 85, 247, 0.18); border-color: rgba(192, 132, 252, 0.46); color: #e9d5ff; }
    .hub-pill.muted, .hub-badge.muted { background: rgba(148, 163, 184, 0.12); border-color: rgba(148, 163, 184, 0.28); color: #94a3b8; }

    .hub-ctrl-group {
      background: rgba(15, 23, 42, 0.78);
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 15px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .hub-ctrl-label {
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

    .hub-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
    .hub-field label {
      font-size: 11.5px;
      font-weight: 700;
      color: #94a3b8;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .hub-input, .hub-select, .hub-textarea {
      width: 100%;
      background: rgba(2, 6, 23, 0.58);
      border: 1px solid rgba(148, 163, 184, 0.26);
      border-radius: 10px;
      color: #f8fafc;
      padding: 9px 11px;
      font-size: 13.5px;
      font-weight: 600;
      outline: none;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }
    .hub-input:focus, .hub-select:focus, .hub-textarea:focus {
      border-color: var(--ht-accent, #38bdf8);
      box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.22);
    }
    .hub-textarea { resize: vertical; min-height: 70px; line-height: 1.45; }
    .hub-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    .hub-form-actions { display: flex; justify-content: flex-end; align-items: center; gap: 8px; flex-wrap: wrap; }
    .hub-form-err { font-size: 12.5px; font-weight: 700; color: #fca5a5; min-height: 16px; }

    .hub-slider {
      width: 100%;
      accent-color: var(--ht-accent, #38bdf8);
      height: 7px;
      cursor: pointer;
    }
    .hub-color-swatch {
      width: 32px;
      height: 32px;
      border-radius: 50%;
      border: 2px solid rgba(255, 255, 255, 0.52);
      cursor: pointer;
      transition: transform 0.12s ease;
    }
    .hub-color-swatch:active { transform: scale(0.92); }

    .hub-meta-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px 12px;
      font-size: 12.5px;
      font-weight: 700;
      color: #cbd5e1;
    }
    .hub-desc-box {
      background: rgba(2, 6, 23, 0.48);
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 12px;
      padding: 10px 12px;
      font-size: 13px;
      color: #e2e8f0;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .hub-empty {
      text-align: center;
      padding: 26px 16px;
      color: #94a3b8;
      font-size: 13px;
      font-weight: 600;
    }
    .hub-spinner {
      display: inline-block;
      width: 16px;
      height: 16px;
      border-radius: 50%;
      border: 2px solid rgba(148, 163, 184, 0.28);
      border-top-color: var(--ht-accent, #38bdf8);
      animation: hubSpin 0.8s linear infinite;
    }
    @keyframes hubSpin { to { transform: rotate(360deg); } }
    @keyframes hubPulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
  `;

  // ===========================================================================
  // 2. Base Shadow DOM Tokens & Dashboard Shell Layout CSS
  // ===========================================================================
  const BASE_CSS = `
    :host {
      --hub-bg: #090d16;
      --hub-surface: var(--ht-card-bg, linear-gradient(155deg, rgba(18, 26, 46, 0.90), rgba(10, 15, 28, 0.95)));
      --hub-surface-2: rgba(15, 23, 42, 0.78);
      --hub-border: var(--ht-card-border, rgba(148, 163, 184, 0.20));
      --hub-border-strong: rgba(148, 163, 184, 0.30);
      --hub-text: var(--ht-title-color, #f8fafc);
      --hub-muted: #94a3b8;
      --hub-sky: #38bdf8;
      --hub-ok: #34d399;
      --hub-warn: #fbbf24;
      --hub-err: #f87171;
      --hub-purple: #a78bfa;
      display: block;
      width: 100%;
      max-width: 100%;
      min-height: 100%;
      box-sizing: border-box;
      font-family: var(--ht-font-body, -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Roboto, sans-serif);
      color: var(--hub-text);
      -webkit-font-smoothing: antialiased;
    }
    *, *::before, *::after { box-sizing: border-box; }
    button, input, select, textarea {
      font-family: inherit;
      touch-action: manipulation;
      -webkit-tap-highlight-color: transparent;
    }

    .hub-shell {
      width: 100%;
      max-width: 1340px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
      min-width: 0;
    }
    .hub-topbar, .hub-card, .hub-panel {
      background: var(--hub-surface);
      border: 1px solid var(--hub-border);
      border-radius: 20px;
      box-shadow: 0 12px 32px rgba(2, 6, 23, 0.38);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      min-width: 0;
    }
    .hub-topbar {
      padding: 14px 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .hub-card, .hub-panel { padding: 14px 16px; }
    .hub-tabs {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .hub-tab {
      appearance: none;
      border: 1px solid rgba(148, 163, 184, 0.22);
      background: rgba(255, 255, 255, 0.05);
      color: #cbd5e1;
      border-radius: 999px;
      padding: 7px 13px;
      font-size: 12.5px;
      font-weight: 700;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
    }
    .hub-tab:hover { background: rgba(255, 255, 255, 0.10); color: #fff; }
    .hub-tab.active {
      background: var(--ht-accent-grad, linear-gradient(135deg, #0ea5e9, #2563eb));
      border-color: var(--ht-accent, #38bdf8);
      box-shadow: 0 4px 14px var(--ht-accent-glow, rgba(56, 189, 248, 0.30));
      color: #ffffff;
    }
    .hub-kpi-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .hub-scroll-x {
      display: flex;
      gap: 8px;
      overflow-x: auto;
      scrollbar-width: none;
      -webkit-overflow-scrolling: touch;
    }
    .hub-scroll-x::-webkit-scrollbar { display: none; }
    ${PRIMITIVES_CSS}
  `;

  // ===========================================================================
  // 3. Style Composition & Shadow DOM Injection Helpers
  // ===========================================================================
  /** Concatenates the universal Shadow DOM stylesheet with optional card-specific CSS. */
  function baseCss(extra = '') {
    return extra ? `${BASE_CSS}\n${extra}` : BASE_CSS;
  }

  /**
   * Idempotently prepends `<style data-hub-ui="1">` into a ShadowRoot.
   * Prepending ensures dashboard-specific stylesheets appended later take cascade precedence,
   * and skipping identical writes avoids unnecessary style recalculation.
   */
  function inject(shadowRoot, extraCss = '') {
    if (!shadowRoot) return null;
    let st = shadowRoot.querySelector('style[data-hub-ui="1"]');
    if (!st) {
      st = document.createElement('style');
      st.setAttribute('data-hub-ui', '1');
      shadowRoot.prepend(st);
    }
    const text = baseCss(extraCss);
    if (st.textContent !== text) {
      st.textContent = text;
    }
    return st;
  }

  // ===========================================================================
  // 4. Public API Export
  // ===========================================================================
  window.HubUI = Object.freeze({
    VERSION: HUB_UI_VER,
    BASE_CSS,
    MODAL_CSS: PRIMITIVES_CSS,
    baseCss,
    inject,
  });
})();
