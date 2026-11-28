/**
 * Home Hub — Global Google Gemini Chat & Voice Assistant Overlay (hub-assist.js) v4
 *
 * Load order: Final global core `extra_module`, loaded after `ha-modal-core.js`, `hub-core.js`,
 * `ha-seasonal-themes.js` (`window.HubTheme`), and `hub-settings-ui.js` (anchors floating
 * Chat/Voice pills directly beside `#ha-floating-seasonal-cog`).
 *
 * Extracted from ha-seasonal-themes.js into its own dedicated global core module (`window.HubAssist`):
 *  - Subscribes to `window.HubTheme` for active theme palette tokens & animated brand FX
 *  - Floating Chat & Voice action pills aligned beside `#ha-floating-seasonal-cog`
 *  - Full Gemini conversation API (`conversation/process` -> `conversation.google_ai_conversation`)
 *  - Web Speech API voice input on HTTPS/localhost + Companion App Assist handoff on HTTP
 *  - Centralized scroll lock & VisualViewport mobile keyboard pinning via `window.HubModal`
 *  - Strict `HubAccess` restriction guard (returns blocked until user resolves so restricted users never see a flash)
 */
(() => {
  const HUB_ASSIST_VER = 5;
  if (window.__hubAssistVer && window.__hubAssistVer >= HUB_ASSIST_VER) return;
  window.__hubAssistVer = HUB_ASSIST_VER;

  if (typeof window.__hubAssistCleanup === 'function') {
    try { window.__hubAssistCleanup(); } catch (_) {}
  }
  if (Array.isArray(window.__hubAssistTimers)) {
    window.__hubAssistTimers.forEach((id) => clearInterval(id));
  }
  window.__hubAssistTimers = [];
  if (typeof window.__hubAssistResizeHandler === 'function') {
    window.removeEventListener('resize', window.__hubAssistResizeHandler);
    window.__hubAssistResizeHandler = null;
  }

  // === Theme Tokens, SVG Icons & Overlay Stylesheet ===

  const LEGACY_ASSIST_IDS = [
    'hub-assist-root',
    'ha-floating-chat-btn',
    'ha-floating-voice-btn',
    'ha-gemini-voice-hud',
    'ha-gemini-assist-dialog',
  ];

  const THEME_TOKEN_KEYS = [
    '--ht-bg-grad',
    '--ht-header-bg',
    '--ht-card-bg',
    '--ht-card-border',
    '--ht-accent',
    '--ht-accent-2',
    '--ht-accent-grad',
    '--ht-accent-glow',
    '--ht-title-color',
    '--ht-font-body',
  ];

  const VOICE_MIC_SVG = `
    <svg class="voice-svg" viewBox="0 0 24 24" fill="none">
      <defs>
        <linearGradient id="haGemGrad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#38bdf8"/>
          <stop offset="50%" stop-color="#818cf8"/>
          <stop offset="100%" stop-color="#f472b6"/>
        </linearGradient>
      </defs>
      <rect x="8.5" y="3" width="6" height="10.5" rx="3" fill="url(#haGemGrad)"/>
      <path d="M5.5 10.5a6 6 0 0 0 12 0" stroke="#e2e8f0" stroke-width="2" stroke-linecap="round"/>
      <path d="M11.5 16.5v3.5M8.5 20h6" stroke="#e2e8f0" stroke-width="2" stroke-linecap="round"/>
      <path d="M19.5 2.5l.65 1.85L22 5l-1.85.65-.65 1.85-.65-1.85L17 5l1.85-.65.65-1.85z" fill="#38bdf8"/>
    </svg>
  `;

  const CHAT_SVG = `
    <svg class="chat-svg" viewBox="0 0 24 24" fill="none">
      <defs>
        <linearGradient id="haChatGrad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#38bdf8"/>
          <stop offset="60%" stop-color="#818cf8"/>
          <stop offset="100%" stop-color="#c084fc"/>
        </linearGradient>
      </defs>
      <path d="M4.5 6.5A3.5 3.5 0 0 1 8 3h8a3.5 3.5 0 0 1 3.5 3.5v6A3.5 3.5 0 0 1 16 16h-5.2L6.4 19.6c-.55.44-1.4.05-1.4-.66V16h-.5A3.5 3.5 0 0 1 4.5 12.5v-6z" stroke="url(#haChatGrad)" stroke-width="2" stroke-linejoin="round" fill="rgba(56,189,248,0.14)"/>
      <circle cx="9.2" cy="9.5" r="1.15" fill="#e2e8f0"/>
      <circle cx="12.2" cy="9.5" r="1.15" fill="#e2e8f0"/>
      <circle cx="15.2" cy="9.5" r="1.15" fill="#e2e8f0"/>
    </svg>
  `;

  const ASSIST_CSS = `
          /* Floating Gemini Voice & Chat buttons sitting directly beside the settings cog */
          #ha-floating-voice-btn,
          #ha-floating-chat-btn {
            position: fixed;
            top: 64px;
            right: 92px;
            z-index: 2147483645;
            height: 38px;
            width: 40px;
            padding: 0;
            border-radius: 999px;
            border: 1.5px solid #38bdf8;
            background: rgba(15, 23, 42, 0.92);
            backdrop-filter: blur(12px);
            -webkit-backdrop-filter: blur(12px);
            color: #f8fafc;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            box-shadow: 0 4px 16px rgba(56, 189, 248, 0.28);
            transition: transform 0.16s ease, box-shadow 0.16s ease, border-color 0.16s ease;
            user-select: none;
            -webkit-tap-highlight-color: transparent;
          }
          #ha-floating-chat-btn {
            right: 140px;
          }
          @media (min-width: 820px) {
            #ha-floating-voice-btn,
            #ha-floating-chat-btn {
              top: 9px;
            }
          }
          #ha-floating-voice-btn:active,
          #ha-floating-chat-btn:active {
            transform: scale(0.92);
          }
          #ha-floating-voice-btn .voice-svg,
          #ha-floating-chat-btn .chat-svg {
            width: 20px;
            height: 20px;
          }

          /* Compact Voice-Only Floating Orb HUD (no chat menu) */
          #ha-gemini-voice-hud {
            position: fixed;
            bottom: 28px;
            left: 50%;
            transform: translateX(-50%);
            z-index: 2147483646;
            width: min(360px, 92vw);
            padding: 16px 18px;
            border-radius: 24px;
            border: 1.5px solid var(--ht-accent, rgba(56, 189, 248, 0.5));
            background: var(--ht-bg-grad, rgba(11, 17, 32, 0.96));
            backdrop-filter: blur(18px);
            -webkit-backdrop-filter: blur(18px);
            box-shadow: 0 20px 56px rgba(0, 0, 0, 0.78), 0 0 28px var(--ht-accent-glow, rgba(56, 189, 248, 0.22));
            color: #f8fafc;
            font-family: var(--ht-font-body, -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', sans-serif);
            display: none;
            flex-direction: column;
            align-items: center;
            gap: 10px;
            text-align: center;
          }
          #ha-gemini-voice-hud.open {
            display: flex;
          }
          .hgv-orb {
            width: 58px;
            height: 58px;
            border-radius: 50%;
            border: 2px solid var(--ht-accent, rgba(56, 189, 248, 0.7));
            background: var(--ht-accent-grad, radial-gradient(circle at 30% 30%, #38bdf8, #6366f1 55%, #1e1b4b 100%));
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            box-shadow: 0 0 24px var(--ht-accent-glow, rgba(56, 189, 248, 0.55));
            transition: transform 0.16s ease;
          }
          .hgv-orb.listening {
            animation: hgvPulse 1.3s ease-in-out infinite;
            border-color: var(--ht-accent-2, #f472b6);
            box-shadow: 0 0 32px var(--ht-accent-glow, rgba(244, 114, 182, 0.7));
          }
          @keyframes hgvPulse {
            0%, 100% { transform: scale(1); }
            50% { transform: scale(1.09); }
          }
          .hgv-status {
            font-size: 13px;
            font-weight: 800;
            color: var(--ht-accent, #7dd3fc);
          }
          .hgv-text {
            font-size: 13.5px;
            line-height: 1.4;
            color: #f1f5f9;
            max-width: 100%;
            overflow-wrap: anywhere;
          }
          .hgv-actions {
            display: flex;
            gap: 8px;
            margin-top: 2px;
          }
          .hgv-btn {
            padding: 6px 12px;
            border-radius: 999px;
            border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.28));
            background: var(--ht-card-bg, rgba(30, 41, 59, 0.85));
            color: #e2e8f0;
            font-size: 12px;
            font-weight: 700;
            cursor: pointer;
          }

          #ha-gemini-assist-dialog {
            padding: 0;
            border: 1.5px solid var(--ht-accent, rgba(56, 189, 248, 0.45));
            border-radius: 22px;
            background: var(--ht-bg-grad, #0b1120);
            color: #f8fafc;
            width: min(460px, 94vw);
            max-height: 82dvh;
            box-shadow: 0 24px 64px rgba(0, 0, 0, 0.78), 0 0 32px var(--ht-accent-glow, rgba(56, 189, 248, 0.25));
            overflow: hidden;
            overscroll-behavior: contain;
            font-family: var(--ht-font-body, -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Inter', sans-serif);
          }
          @media (max-width: 800px) {
            #ha-gemini-assist-dialog {
              margin: max(env(safe-area-inset-top, 56px), 56px) auto auto;
              max-height: calc(100dvh - max(env(safe-area-inset-top, 56px), 56px) - 20px);
            }
          }
          #ha-gemini-assist-dialog::backdrop {
            background: rgba(2, 6, 23, 0.72);
            backdrop-filter: blur(8px);
            -webkit-backdrop-filter: blur(8px);
          }
          .hga-wrap {
            display: flex;
            flex-direction: column;
            max-height: inherit;
          }
          .hga-head {
            position: relative;
            overflow: hidden;
            display: flex;
            align-items: center;
            justify-content: space-between;
            flex-shrink: 0;
            padding: 14px 16px;
            border-bottom: 1.5px solid var(--ht-card-border, rgba(148, 163, 184, 0.22));
            background: var(--ht-header-bg, linear-gradient(135deg, rgba(14, 165, 233, 0.14), rgba(99, 102, 241, 0.12)));
          }
          .hga-head::after {
            content: "";
            position: absolute;
            left: 0;
            right: 0;
            bottom: 0;
            height: 2px;
            background: linear-gradient(90deg, transparent, var(--ht-accent, #38bdf8), var(--ht-accent-2, #818cf8), transparent);
            opacity: 0.85;
            pointer-events: none;
          }
          .hga-head-fx {
            position: absolute;
            inset: 0;
            pointer-events: none;
            z-index: 0;
            opacity: 0.8;
          }
          .hga-title-row {
            position: relative;
            z-index: 2;
            display: flex;
            align-items: center;
            gap: 9px;
          }
          .hga-theme-emblem {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            width: 24px;
            height: 24px;
            flex-shrink: 0;
            filter: drop-shadow(0 0 6px var(--ht-accent-glow, rgba(56, 189, 248, 0.45)));
          }
          .hga-title {
            font-size: 15px;
            font-weight: 800;
            color: var(--ht-title-color, #f8fafc);
            text-shadow: 0 0 12px var(--ht-accent-glow, transparent);
          }
          .hga-sub {
            font-size: 11px;
            color: #cbd5e1;
            font-weight: 600;
          }
          .hga-close {
            position: relative;
            z-index: 2;
            width: 32px;
            height: 32px;
            border-radius: 999px;
            border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.25));
            background: rgba(15, 23, 42, 0.72);
            color: #e2e8f0;
            font-size: 15px;
            cursor: pointer;
          }
          .hga-msgs {
            padding: 14px 16px;
            overflow-y: auto;
            overscroll-behavior: contain;
            -webkit-overflow-scrolling: touch;
            touch-action: pan-y;
            display: flex;
            flex-direction: column;
            gap: 10px;
            flex: 1 1 auto;
            min-height: 64px;
            max-height: none;
          }
          .hga-msg {
            padding: 10px 13px;
            border-radius: 14px;
            font-size: 13.5px;
            line-height: 1.45;
            max-width: 88%;
            word-wrap: break-word;
          }
          .hga-msg.user {
            align-self: flex-end;
            background: var(--ht-accent-grad, linear-gradient(135deg, #0284c7, #4f46e5));
            box-shadow: 0 4px 14px var(--ht-accent-glow, rgba(2, 132, 199, 0.35));
            color: #ffffff;
            border-bottom-right-radius: 4px;
          }
          .hga-msg.bot {
            align-self: flex-start;
            background: var(--ht-card-bg, rgba(30, 41, 59, 0.88));
            border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.18));
            color: #f1f5f9;
            border-bottom-left-radius: 4px;
          }
          .hga-chips {
            display: flex;
            flex-wrap: wrap;
            flex-shrink: 0;
            gap: 6px;
            padding: 0 16px 10px;
          }
          html[data-hub-kb-open="1"] .hga-chips {
            flex-wrap: nowrap;
            overflow-x: auto;
            -webkit-overflow-scrolling: touch;
            padding-bottom: 8px;
          }
          html[data-hub-kb-open="1"] .hga-chip {
            flex-shrink: 0;
          }
          .hga-chip {
            padding: 5px 10px;
            border-radius: 999px;
            border: 1px solid var(--ht-card-border, rgba(56, 189, 248, 0.28));
            background: var(--ht-card-bg, rgba(30, 41, 59, 0.65));
            color: #f1f5f9;
            font-size: 11.5px;
            font-weight: 600;
            cursor: pointer;
            transition: border-color 0.15s ease, box-shadow 0.15s ease;
          }
          .hga-chip:hover {
            border-color: var(--ht-accent, #38bdf8);
            box-shadow: 0 0 10px var(--ht-accent-glow, rgba(56, 189, 248, 0.28));
          }
          .hga-bar {
            display: flex;
            align-items: center;
            flex-shrink: 0;
            gap: 8px;
            padding: 12px 14px;
            border-top: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.16));
            background: var(--ht-header-bg, rgba(15, 23, 42, 0.92));
          }
          .hga-input {
            flex: 1;
            min-width: 0;
            height: 38px;
            padding: 0 12px;
            border-radius: 999px;
            border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.25));
            background: rgba(2, 6, 23, 0.72);
            color: #f8fafc;
            font-family: inherit;
            font-size: 16px;
            outline: none;
          }
          .hga-input:focus {
            border-color: var(--ht-accent, #38bdf8);
            box-shadow: 0 0 0 2px var(--ht-accent-glow, rgba(56, 189, 248, 0.22));
          }
          .hga-icon-btn {
            width: 38px;
            height: 38px;
            border-radius: 999px;
            border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.25));
            background: var(--ht-card-bg, rgba(30, 41, 59, 0.9));
            color: #f8fafc;
            font-size: 16px;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
          }
          .hga-icon-btn.listening {
            border-color: #ef4444;
            background: rgba(239, 68, 68, 0.25);
            box-shadow: 0 0 14px rgba(239, 68, 68, 0.55);
          }
          .hga-icon-btn.send {
            background: var(--ht-accent-grad, linear-gradient(135deg, #0284c7, #4f46e5));
            border-color: var(--ht-accent, transparent);
            box-shadow: 0 2px 12px var(--ht-accent-glow, rgba(2, 132, 199, 0.35));
          }
  `;

  // === Runtime State, Access Guard & Theme Helpers ===

  const state = {
    messages: null,
    busy: false,
    listening: false,
    statusNote: '',
    convId: null,
    rec: null,
    closing: false,
  };

  function getHass(hassOverride = null) {
    if (hassOverride && hassOverride.user) return hassOverride;
    try {
      const haEl = document.querySelector('home-assistant');
      if (haEl && haEl.hass) return haEl.hass;
    } catch (_) {}
    return null;
  }

  /**
   * Determine whether Gemini Assist must stay hidden/disabled for the current user.
   * Fails closed while `hass.user` is still hydrating so restricted profiles never see a button flash.
   */
  function isBlocked(hassOverride = null) {
    const hass = getHass(hassOverride);
    if (!hass || !hass.user) return true;
    if (window.HubAccess && typeof window.HubAccess.canUseAssist === 'function') {
      return !window.HubAccess.canUseAssist(hass);
    }
    if (window.HubAccess && typeof window.HubAccess.isRestricted === 'function') {
      return Boolean(window.HubAccess.isRestricted(hass));
    }
    if (hass.user.is_owner || hass.user.is_admin) return false;
    return false;
  }

  function escHtml(s) {
    if (window.HubCore && typeof window.HubCore.esc === 'function') {
      return window.HubCore.esc(s);
    }
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let activeThemeSnapshot = null;

  function getActiveThemeMeta() {
    try {
      const snap = activeThemeSnapshot || (window.HubTheme && typeof window.HubTheme.getSnapshot === 'function' ? window.HubTheme.getSnapshot() : null);
      if (snap && snap.theme) {
        return {
          id: snap.theme.id || 'default',
          svg: (snap.brandFx && snap.brandFx.svg) || '',
          bgSvg: (snap.brandFx && snap.brandFx.bgSvg) || '',
        };
      }
      const mgr = window.__haSeasonalThemeManager;
      if (mgr && typeof mgr.getEffectiveTheme === 'function') {
        const eff = mgr.getEffectiveTheme();
        const fx = typeof mgr.getBrandFx === 'function' ? mgr.getBrandFx(eff && eff.id) : null;
        return {
          id: (eff && eff.id) || 'default',
          svg: (fx && fx.svg) || '',
          bgSvg: (fx && fx.bgSvg) || '',
        };
      }
    } catch (_) {}
    return {
      id: (document.documentElement && document.documentElement.dataset && document.documentElement.dataset.htTheme) || 'default',
      svg: '',
      bgSvg: '',
    };
  }

  function syncThemeTokens(rootOverlay) {
    if (!rootOverlay) return;
    const snapTokens = activeThemeSnapshot && activeThemeSnapshot.tokens;
    if (snapTokens) {
      for (const tk of THEME_TOKEN_KEYS) {
        const tv = snapTokens[tk];
        if (tv && rootOverlay.style.getPropertyValue(tk) !== tv) {
          rootOverlay.style.setProperty(tk, tv);
        }
      }
      return;
    }
    if (!document.documentElement) return;
    const docStyle = document.documentElement.style;
    for (const tk of THEME_TOKEN_KEYS) {
      const tv = docStyle.getPropertyValue(tk);
      if (tv && rootOverlay.style.getPropertyValue(tk) !== tv) {
        rootOverlay.style.setProperty(tk, tv);
      }
    }
  }

  // === Overlay DOM, Modal Rendering & Lifecycle ===

  /** Coordinate background scroll lock and mobile VisualViewport pinning with `window.HubModal`. */
  function setScrollLocked(locked, targetDlg = null) {
    if (window.HubModal && typeof window.HubModal.setModalOpen === 'function') {
      const activeDlg = targetDlg || document.getElementById('ha-gemini-assist-dialog');
      window.HubModal.setModalOpen('ha-gemini-assist', Boolean(locked), activeDlg, () => {
        close();
      });
      return;
    }
    if (document.documentElement) {
      document.documentElement.style.overflow = locked ? 'hidden' : '';
    }
    if (document.body) {
      document.body.style.overflow = locked ? 'hidden' : '';
    }
  }

  function cleanupLegacyAssistNodes(keepRoot = null) {
    for (const id of LEGACY_ASSIST_IDS) {
      try {
        document.querySelectorAll(`#${id}`).forEach((el) => {
          if (keepRoot && (el === keepRoot || keepRoot.contains(el))) return;
          el.remove();
        });
      } catch (_) {}
    }
  }

  function bindOverlayEvents(root) {
    const floatChat = root.querySelector('#ha-floating-chat-btn');
    if (floatChat) {
      floatChat.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        openChat();
      });
    }
    const floatVoice = root.querySelector('#ha-floating-voice-btn');
    if (floatVoice) {
      floatVoice.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        openVoice();
      });
    }
  }

  function ensureRootOverlay() {
    const existing = document.getElementById('hub-assist-root');
    if (existing) {
      cleanupLegacyAssistNodes(existing);
      return existing;
    }
    if (!document.body) return null;
    cleanupLegacyAssistNodes(null);

    const root = document.createElement('div');
    root.id = 'hub-assist-root';
    root.innerHTML = `
      <style>${ASSIST_CSS}</style>
      <button id="ha-floating-chat-btn" title="Google Gemini Chat" style="display:none;">
        ${CHAT_SVG}
      </button>
      <button id="ha-floating-voice-btn" title="Google Gemini Voice" style="display:none;">
        ${VOICE_MIC_SVG}
      </button>
      <div id="ha-gemini-voice-hud"></div>
      <dialog id="ha-gemini-assist-dialog"></dialog>
    `;
    document.body.appendChild(root);
    syncThemeTokens(root);
    bindOverlayEvents(root);
    return root;
  }

  /** Render the Gemini chat `<dialog>` while preserving any unsent input draft and focus across redraws. */
  function renderGeminiModal() {
    const dlg = document.getElementById('ha-gemini-assist-dialog');
    if (!dlg) return;
    const prevInp = dlg.querySelector('#hga-text-input');
    const prevDraft = prevInp ? prevInp.value : '';
    const hadInputFocus = Boolean(prevInp && document.activeElement === prevInp);
    const themeMeta = getActiveThemeMeta();
    dlg.dataset.gemTheme = themeMeta.id;
    const msgsHtml = (state.messages || []).map((m) =>
      `<div class="hga-msg ${m.role === 'user' ? 'user' : 'bot'}">${escHtml(m.text)}</div>`
    ).join('');

    dlg.innerHTML = `
      <div class="hga-wrap">
        <div class="hga-head">
          <div class="hga-head-fx" aria-hidden="true">${themeMeta.bgSvg || ''}</div>
          <div class="hga-title-row">
            <span class="hga-theme-emblem" aria-hidden="true">${themeMeta.svg || VOICE_MIC_SVG}</span>
            <div>
              <div class="hga-title">Google Gemini Assist</div>
              <div class="hga-sub">${state.listening ? '🎙️ Listening… speak now' : (state.statusNote || 'Smart Home · Lock-Only (Unlock &amp; Cameras Disabled)')}</div>
            </div>
          </div>
          <button class="hga-close" data-hga-close="1" title="Close">✖</button>
        </div>
        <div class="hga-msgs" id="hga-msgs-box">
          ${msgsHtml}
          ${state.busy ? '<div class="hga-msg bot">Thinking…</div>' : ''}
        </div>
        <div class="hga-chips">
          <button class="hga-chip" data-hga-chip="What is the current kitchen temperature?">🌡️ Kitchen temp</button>
          <button class="hga-chip" data-hga-chip="Which lights are currently on?">💡 Lights on</button>
          <button class="hga-chip" data-hga-chip="What are the Brother printer ink levels?">🖨️ Printer ink</button>
          <button class="hga-chip" data-hga-chip="Turn off all downstairs lights">🌙 Downstairs off</button>
        </div>
        <div class="hga-bar">
          <button class="hga-icon-btn ${state.listening ? 'listening' : ''}" data-hga-mic="1" title="Speak">${state.listening ? '⏹' : '🎙️'}</button>
          <input class="hga-input" id="hga-text-input" type="text" placeholder="${state.listening ? 'Listening…' : 'Ask Gemini or control your home...'}" autocomplete="off" />
          <button class="hga-icon-btn send" data-hga-send="1" title="Send">➤</button>
        </div>
      </div>
    `;

    const nextInp = dlg.querySelector('#hga-text-input');
    if (nextInp) {
      if (prevDraft) nextInp.value = prevDraft;
      if (hadInputFocus) nextInp.focus();
    }
    const box = dlg.querySelector('#hga-msgs-box');
    if (box) box.scrollTop = box.scrollHeight;

    if (!dlg._hgaBound) {
      dlg._hgaBound = true;
      dlg.addEventListener('close', () => {
        if (!state.closing) close();
      });
      dlg.addEventListener('cancel', (e) => {
        e.preventDefault();
        close();
      });
      dlg.addEventListener('click', (e) => {
        if (e.target === dlg || e.target.closest('[data-hga-close]')) {
          close();
          return;
        }
        const chip = e.target.closest('[data-hga-chip]');
        if (chip) {
          void sendGeminiPrompt(chip.getAttribute('data-hga-chip'));
          return;
        }
        if (e.target.closest('[data-hga-mic]')) {
          toggleGeminiMic(false);
          return;
        }
        if (e.target.closest('[data-hga-send]')) {
          const inp = dlg.querySelector('#hga-text-input');
          if (inp && inp.value.trim()) {
            const q = inp.value.trim();
            inp.value = '';
            void sendGeminiPrompt(q);
          }
        }
      });
      dlg.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target && e.target.id === 'hga-text-input') {
          e.preventDefault();
          const q = e.target.value.trim();
          if (q) {
            e.target.value = '';
            void sendGeminiPrompt(q);
          }
        }
      });
    }
  }

  function openGeminiModal(autoListen = false) {
    if (isBlocked()) return;
    const root = ensureRootOverlay();
    if (!root) return;
    const dlg = document.getElementById('ha-gemini-assist-dialog');
    if (!dlg) return;

    if (!Array.isArray(state.messages)) {
      state.messages = [
        {
          role: 'bot',
          text: 'Hi! I am Google Gemini for your smart home. Tap the mic or type a command — locking doors is allowed, while unlocking and cameras are disabled for security.',
        },
      ];
    }
    state.busy = false;
    state.listening = false;
    state.statusNote = '';
    syncThemeTokens(root);
    renderGeminiModal();

    if (!dlg.open) {
      try {
        dlg.showModal();
      } catch (_) {
        dlg.setAttribute('open', '');
      }
    }
    setScrollLocked(true, dlg);
    if (window.HubModal && typeof window.HubModal.syncViewport === 'function') {
      window.HubModal.syncViewport();
    }

    if (autoListen) {
      setTimeout(() => toggleGeminiMic(true), 80);
    } else {
      // Skip auto-focus on touch/mobile viewports so opening the dialog does not immediately raise the soft keyboard
      const isTouch = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '') || window.innerWidth <= 800;
      if (!isTouch) {
        const inp = dlg.querySelector('#hga-text-input');
        if (inp) setTimeout(() => inp.focus(), 60);
      }
    }
  }

  function close() {
    if (state.closing) return;
    state.closing = true;
    try {
      const dlg = document.getElementById('ha-gemini-assist-dialog');
      if (state.rec) {
        try { state.rec.stop(); } catch (_) {}
        state.rec = null;
      }
      state.listening = false;
      setScrollLocked(false, dlg);
      if (dlg && (dlg.open || dlg.hasAttribute('open'))) {
        try { dlg.close(); } catch (_) { dlg.removeAttribute('open'); }
      }
      const voiceHud = document.getElementById('ha-gemini-voice-hud');
      if (voiceHud) voiceHud.classList.remove('open');
    } finally {
      state.closing = false;
    }
  }

  // === Speech Recognition & Gemini Conversation API ===

  /** Toggle browser Web Speech recognition on secure origins, or hand off to native Companion App Assist on HTTP. */
  function toggleGeminiMic(fromAuto = false) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR || !window.isSecureContext) {
      // On plain HTTP in the iOS/Android Companion App, hand off to native Companion App voice
      const hass = getHass();
      try {
        const ext = hass && hass.auth && hass.auth.external;
        if (ext && ext.config && ext.config.hasAssist && typeof ext.fireMessage === 'function') {
          close();
          ext.fireMessage({
            type: 'assist/show',
            payload: { pipeline_id: '01m85n60k2n8434549ft5x5tkv', start_listening: true },
          });
          return;
        }
      } catch (_) {}
      state.statusNote = 'In-browser mic requires HTTPS — type below or use iOS App';
      renderGeminiModal();
      const inp = document.querySelector('#hga-text-input');
      if (inp) inp.focus();
      return;
    }

    if (state.listening && state.rec) {
      try { state.rec.stop(); } catch (_) {}
      state.listening = false;
      renderGeminiModal();
      return;
    }

    try {
      const rec = new SR();
      rec.lang = 'en-US';
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      state.rec = rec;
      state.listening = true;
      state.statusNote = '';
      renderGeminiModal();
      rec.onresult = (ev) => {
        const transcript = ev.results && ev.results[0] && ev.results[0][0] ? ev.results[0][0].transcript : '';
        state.listening = false;
        renderGeminiModal();
        if (transcript && transcript.trim()) {
          void sendGeminiPrompt(transcript.trim(), true);
        }
      };
      rec.onerror = (ev) => {
        state.listening = false;
        const code = ev && ev.error ? ev.error : '';
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          state.statusNote = 'Mic permission blocked on HTTP — type below or enable HTTPS';
        }
        renderGeminiModal();
      };
      rec.onend = () => {
        state.listening = false;
        renderGeminiModal();
      };
      rec.start();
    } catch (_) {
      state.listening = false;
      if (!fromAuto) state.statusNote = 'Voice mic unavailable on plain HTTP';
      renderGeminiModal();
    }
  }

  /**
   * Send a user prompt to HA's Google AI conversation agent via WebSocket (preserving multi-turn `convId`),
   * falling back to the backend HTTP endpoint if `hass.callWS` is unavailable, and optionally speak the reply.
   */
  async function sendGeminiPrompt(text, speakReply = false) {
    if (!text || state.busy) return;
    state.messages = state.messages || [];
    state.messages.push({ role: 'user', text });
    state.busy = true;
    renderGeminiModal();

    let replyText = '';
    try {
      const hass = getHass();
      if (hass && typeof hass.callWS === 'function') {
        const payload = {
          type: 'conversation/process',
          text,
          agent_id: 'conversation.google_ai_conversation',
        };
        if (state.convId) payload.conversation_id = state.convId;
        const res = await hass.callWS(payload);
        if (res && res.conversation_id) state.convId = res.conversation_id;
        replyText = (res && res.response && res.response.speech && res.response.speech.plain && res.response.speech.plain.speech) || 'Done.';
      } else {
        const resp = await fetch(`/api/home_hub/status?action=gemini_setup&test=1&q=${encodeURIComponent(text)}`);
        const js = await resp.json();
        const tr = js && js.test_reply;
        replyText = (tr && tr.response && tr.response.speech && tr.response.speech.plain && tr.response.speech.plain.speech) || 'Done.';
      }
    } catch (err) {
      replyText = `Sorry, Gemini request failed: ${err && err.message ? err.message : 'unknown error'}`;
    }

    state.busy = false;
    state.messages.push({ role: 'bot', text: replyText });
    renderGeminiModal();

    if (speakReply && window.speechSynthesis && replyText) {
      try {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(replyText);
        window.speechSynthesis.speak(u);
      } catch (_) {}
    }
  }

  // === Floating Pill Alignment, Store Subscription & Global API ===

  function openChat() {
    ensureRootOverlay();
    if (isBlocked()) return;
    openGeminiModal(false);
  }

  function openVoice() {
    ensureRootOverlay();
    if (isBlocked()) return;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    // If browser/webview supports SpeechRecognition (HTTPS or localhost), open the single dark popup with voice immediately active!
    if (SR && window.isSecureContext) {
      openGeminiModal(true);
      return;
    }

    // On plain HTTP inside the HA iOS/Android Companion App, Apple/Android block webview mic access,
    // so launch the native Companion App Assist voice sheet directly with live mic active.
    const hass = getHass();
    try {
      const ext = hass && hass.auth && hass.auth.external;
      if (ext && ext.config && ext.config.hasAssist && typeof ext.fireMessage === 'function') {
        ext.fireMessage({
          type: 'assist/show',
          payload: { pipeline_id: '01m85n60k2n8434549ft5x5tkv', start_listening: true },
        });
        return;
      }
    } catch (_) {}

    // Desktop HTTP fallback: open the single dark popup and attempt voice / inform about HTTPS mic requirement
    openGeminiModal(true);
  }

  /**
   * Enforce access visibility and anchor the floating Voice & Chat pills to `#ha-floating-seasonal-cog`'s
   * measured top offset, width, and theme border so header pills never collide across viewports.
   */
  function syncPosition() {
    const rootOverlay = ensureRootOverlay();
    if (!rootOverlay) return;
    syncThemeTokens(rootOverlay);

    const floatVoice = document.getElementById('ha-floating-voice-btn');
    const floatChat = document.getElementById('ha-floating-chat-btn');

    if (isBlocked()) {
      if (floatVoice) floatVoice.style.setProperty('display', 'none', 'important');
      if (floatChat) floatChat.style.setProperty('display', 'none', 'important');
      const gemDlgNow = document.getElementById('ha-gemini-assist-dialog');
      const voiceHud = document.getElementById('ha-gemini-voice-hud');
      if ((gemDlgNow && (gemDlgNow.open || gemDlgNow.hasAttribute('open'))) || (voiceHud && voiceHud.classList.contains('open'))) {
        close();
      }
      return;
    }

    const isIOSOrMobile = window.innerWidth <= 800 || /iPhone|iPad|iPod/i.test(navigator.userAgent || '');
    const docStyle = document.documentElement ? document.documentElement.style : null;
    const accentFallback = (docStyle && docStyle.getPropertyValue('--ht-accent').trim()) || '#38bdf8';
    const glowFallback = (docStyle && docStyle.getPropertyValue('--ht-accent-glow').trim()) || 'rgba(56, 189, 248, 0.28)';

    const floatCog = document.getElementById('ha-floating-seasonal-cog');
    let cogW = 72;
    let topVal = isIOSOrMobile ? '64px' : '9px';
    let borderCol = accentFallback;
    let boxShad = `0 4px 16px ${glowFallback}`;

    if (floatCog) {
      const cogRect = floatCog.getBoundingClientRect();
      cogW = Math.round(cogRect.width || 72);
      if (floatCog.style.top) {
        topVal = floatCog.style.top;
      } else if (cogRect.top > 0) {
        topVal = `${Math.round(cogRect.top)}px`;
      }
      if (floatCog.style.borderColor) borderCol = floatCog.style.borderColor;
      if (floatCog.style.boxShadow) boxShad = floatCog.style.boxShadow;
    }

    if (floatVoice) {
      floatVoice.style.removeProperty('display');
      floatVoice.style.top = topVal;
      floatVoice.style.right = `${cogW + 20}px`;
      floatVoice.style.borderColor = borderCol;
      floatVoice.style.boxShadow = boxShad;
    }
    if (floatChat) {
      floatChat.style.removeProperty('display');
      floatChat.style.top = topVal;
      floatChat.style.right = `${cogW + 68}px`;
      floatChat.style.borderColor = borderCol;
      floatChat.style.boxShadow = boxShad;
    }

    const gemDlg = document.getElementById('ha-gemini-assist-dialog');
    const themeMeta = getActiveThemeMeta();
    if (gemDlg && gemDlg.open && gemDlg.dataset.gemTheme !== themeMeta.id) {
      gemDlg.dataset.gemTheme = themeMeta.id;
      renderGeminiModal();
    }
  }

  function applyTheme(snapshot = null) {
    if (snapshot && snapshot.theme) {
      activeThemeSnapshot = snapshot;
    }
    syncPosition();
  }

  let unsubscribeTheme = null;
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
  const onAccessChange = () => {
    syncPosition();
  };

  function boot() {
    window.addEventListener('hub-theme-ready', onThemeReady);
    window.addEventListener('hub-theme-change', onThemeChange);
    window.addEventListener('hub-access-change', onAccessChange);
    bindThemeStore();
    syncPosition();
    window.__hubAssistTimers.push(setInterval(() => syncPosition(), 750));
    window.__hubAssistResizeHandler = () => syncPosition();
    window.addEventListener('resize', window.__hubAssistResizeHandler, { passive: true });
  }

  window.__hubAssistCleanup = () => {
    if (unsubscribeTheme) {
      try { unsubscribeTheme(); } catch (_) {}
      unsubscribeTheme = null;
    }
    window.removeEventListener('hub-theme-ready', onThemeReady);
    window.removeEventListener('hub-theme-change', onThemeChange);
    window.removeEventListener('hub-access-change', onAccessChange);
  };

  window.HubAssist = {
    ver: HUB_ASSIST_VER,
    isBlocked,
    applyTheme,
    syncPosition,
    openChat,
    openVoice,
    close,
  };

  if (document.readyState === 'loading' || !document.body) {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
