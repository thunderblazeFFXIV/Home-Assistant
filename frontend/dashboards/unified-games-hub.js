/**
 * Unified Game Servers Hub
 * Custom Lovelace Panel Card: custom:unified-games-hub
 *
 * Multi-game dedicated server control console featuring:
 *  - Topbar status & KPI pills, Proxmox VE VM power controls (Start / Shut Down),
 *    and host CPU/RAM/disk telemetry.
 *  - Per-game server cards (systemd state, connect info, backup mount/staleness
 *    health, live job progress, and start/stop/restart/update/backup/logs actions).
 *  - Recent server job history with live-streaming job output modal.
 *  - Add/Edit Game modal with built-in + live SteamCMD-verified catalog search,
 *    automatic conflict-free port/slug resolution, and 1-click VM provisioning.
 *
 * Integrations: Home Assistant `games_hub` backend (`home_hub/games.py`),
 * game-server-agent REST API, Proxmox VE power control, HubModal portals,
 * and HubAccess admin gating.
 */
(() => {
  const GAMES_HUB_VER = 24;

  const EXTRA_CSS = `
    .gs-wrap {
      padding: 12px 14px 36px;
      width: 100%;
      max-width: 1360px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
      min-width: 0;
    }
    .gs-title-block {
      display: flex;
      align-items: center;
      gap: 11px;
      min-width: 0;
    }
    .gs-emblem {
      width: 40px;
      height: 40px;
      border-radius: 13px;
      background: linear-gradient(135deg, rgba(168, 85, 247, 0.30), rgba(56, 189, 248, 0.24));
      border: 1px solid rgba(192, 132, 252, 0.45);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 21px;
      flex-shrink: 0;
    }
    .gs-title {
      font-size: 18px;
      font-weight: 800;
      letter-spacing: -0.01em;
      line-height: 1.2;
      color: var(--hub-text, #f8fafc);
    }
    .gs-sub {
      font-size: 12px;
      color: var(--hub-muted, #94a3b8);
      font-weight: 600;
      margin-top: 2px;
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .gs-dot {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #64748b;
      flex-shrink: 0;
    }
    .gs-dot.on { background: #34d399; box-shadow: 0 0 8px rgba(52, 211, 153, 0.75); }
    .gs-dot.warn { background: #fbbf24; box-shadow: 0 0 8px rgba(251, 191, 36, 0.75); }
    .gs-dot.err { background: #f87171; box-shadow: 0 0 8px rgba(248, 113, 113, 0.75); }
    .gs-dot.busy { background: #38bdf8; animation: hubPulse 1.1s ease-in-out infinite; }

    .gs-alert {
      border-radius: 16px;
      padding: 13px 15px;
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      font-size: 13px;
      line-height: 1.45;
    }
    .gs-alert.warn {
      background: rgba(245, 158, 11, 0.14);
      border: 1px solid rgba(251, 191, 36, 0.45);
      color: #fef3c7;
    }
    .gs-alert.err {
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(248, 113, 113, 0.45);
      color: #fee2e2;
    }
    .gs-alert.info {
      background: rgba(56, 189, 248, 0.12);
      border: 1px solid rgba(56, 189, 248, 0.40);
      color: #e0f2fe;
    }
    .gs-code-block {
      background: rgba(2, 6, 23, 0.78);
      border: 1px solid rgba(148, 163, 184, 0.24);
      border-radius: 11px;
      padding: 10px 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      line-height: 1.5;
      color: #e2e8f0;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
      margin-top: 8px;
    }

    .gs-host-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 10px;
    }
    .gs-metric {
      background: rgba(15, 23, 42, 0.72);
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 14px;
      padding: 11px 13px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 0;
    }
    .gs-metric-hd {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11.5px;
      font-weight: 700;
      color: #94a3b8;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .gs-metric-val {
      font-size: 16px;
      font-weight: 800;
      color: #f8fafc;
      font-variant-numeric: tabular-nums;
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 6px;
    }
    .gs-metric-sub {
      font-size: 11px;
      color: #94a3b8;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .gs-bar-track {
      height: 6px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.18);
      overflow: hidden;
    }
    .gs-bar-fill {
      height: 100%;
      border-radius: 999px;
      background: linear-gradient(90deg, #38bdf8, #818cf8);
      transition: width 0.3s ease;
    }
    .gs-bar-fill.warn { background: linear-gradient(90deg, #f59e0b, #fbbf24); }
    .gs-bar-fill.err { background: linear-gradient(90deg, #ef4444, #f87171); }

    .gs-games-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
      gap: 14px;
    }
    .gs-game-card {
      background: var(--hub-surface);
      border: 1px solid var(--hub-border);
      border-radius: 20px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      box-shadow: 0 12px 32px rgba(2, 6, 23, 0.38);
      min-width: 0;
    }
    .gs-game-card.running {
      border-color: rgba(52, 211, 153, 0.38);
    }
    .gs-game-card.busy {
      border-color: rgba(56, 189, 248, 0.55);
    }
    .gs-game-hd {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
    }
    .gs-game-id-wrap {
      display: flex;
      align-items: center;
      gap: 11px;
      min-width: 0;
    }
    .gs-game-icon {
      width: 44px;
      height: 44px;
      border-radius: 14px;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(148, 163, 184, 0.24);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 24px;
      flex-shrink: 0;
    }
    .gs-game-name {
      font-size: 16.5px;
      font-weight: 800;
      color: #f8fafc;
      line-height: 1.25;
      word-break: break-word;
    }
    .gs-game-svc {
      font-size: 11.5px;
      color: #94a3b8;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      margin-top: 2px;
    }

    .gs-stat-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
    }
    .gs-stat {
      background: rgba(2, 6, 23, 0.44);
      border: 1px solid rgba(148, 163, 184, 0.14);
      border-radius: 12px;
      padding: 8px 10px;
      min-width: 0;
    }
    .gs-stat-lbl {
      font-size: 10.5px;
      font-weight: 700;
      color: #94a3b8;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .gs-stat-v {
      font-size: 13.5px;
      font-weight: 800;
      color: #f8fafc;
      margin-top: 2px;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .gs-addr-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      background: rgba(2, 6, 23, 0.50);
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 12px;
      padding: 7px 10px;
      flex-wrap: wrap;
    }
    .gs-addr-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12.5px;
      font-weight: 700;
      color: #bae6fd;
    }

    .gs-backup-box {
      background: rgba(15, 23, 42, 0.72);
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 13px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .gs-backup-box.warn {
      border-color: rgba(251, 191, 36, 0.45);
      background: rgba(245, 158, 11, 0.08);
    }
    .gs-backup-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 12px;
      color: #cbd5e1;
      font-weight: 600;
    }

    .gs-active-job {
      background: rgba(14, 165, 233, 0.14);
      border: 1px solid rgba(56, 189, 248, 0.45);
      border-radius: 12px;
      padding: 9px 11px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12.5px;
      font-weight: 700;
      color: #e0f2fe;
    }

    .gs-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
      padding-top: 2px;
    }

    .gs-jobs-list {
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .gs-job-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 12px;
      border-radius: 12px;
      background: rgba(2, 6, 23, 0.46);
      border: 1px solid rgba(148, 163, 184, 0.16);
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease;
      flex-wrap: wrap;
    }
    .gs-job-row:hover {
      background: rgba(255, 255, 255, 0.07);
      border-color: rgba(148, 163, 184, 0.34);
    }
    .gs-sec-hd {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 10px;
      flex-wrap: wrap;
    }
    .gs-sec-title {
      font-size: 14px;
      font-weight: 800;
      color: #f8fafc;
      letter-spacing: 0.01em;
    }

    @media (max-width: 680px) {
      .gs-wrap { padding: 8px 10px 30px; }
      .gs-games-grid { grid-template-columns: 1fr; }
      .gs-host-grid { grid-template-columns: 1fr 1fr; }
      .gs-stat-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    }
  `;

  // === Formatting Helpers ===

  function fmtUptime(secRaw) {
    const sec = Math.max(0, Math.floor(Number(secRaw) || 0));
    if (!sec) return '—';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m`;
    return `${sec}s`;
  }

  function fmtAgeHours(hRaw) {
    if (hRaw === null || hRaw === undefined || Number.isNaN(Number(hRaw))) return 'Never';
    const h = Number(hRaw);
    if (h < 1 / 60) return 'Just now';
    if (h < 1) return `${Math.round(h * 60)}m ago`;
    if (h < 48) return `${h.toFixed(1)}h ago`;
    return `${(h / 24).toFixed(1)}d ago`;
  }

  function fmtMem(mbRaw) {
    if (mbRaw === null || mbRaw === undefined || Number.isNaN(Number(mbRaw))) return '—';
    const mb = Number(mbRaw);
    if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
    return `${Math.round(mb)} MB`;
  }

  function fmtIsoShort(iso) {
    if (!iso) return '—';
    try {
      const dt = new Date(iso);
      if (Number.isNaN(dt.getTime())) return iso;
      return dt.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
    } catch (_) {
      return iso;
    }
  }

  class UnifiedGamesHub extends (window.HubCardBase || HTMLElement) {
    // === Lifecycle & State ===

    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._hass = null;
      this._config = {};
      this._version = GAMES_HUB_VER;
      this._initialized = false;
      this._layout = 'desktop';

      this._data = null;
      this._loading = true;
      this._error = '';
      this._busyGameIds = new Set();
      this._vmPowerBusy = false;
      this._vmBootingSince = 0;

      this._pollTimer = null;
      this._fastPollTimer = null;
      this._openJobId = '';
      this._openLogGameId = '';
      this._openLogLines = 150;

      this._boundVisRefresh = () => {
        if (!document.hidden) void this._fetchStatus(false);
      };
    }

    setConfig(config) {
      this._config = config || {};
    }

    set hass(hass) {
      this._hass = hass;
      if (!this._initialized) {
        this._initDom();
        this._initialized = true;
      }
    }

    // Mounts DOM, installs mobile PTR/layout guards, and starts 15s steady-state polling.
    connectedCallback() {
      if (!this._initialized) {
        this._initDom();
        this._initialized = true;
      }
      if (typeof this._installPullToRefreshBlocker === 'function') {
        this._installPullToRefreshBlocker();
      } else if (window.HubCore && window.HubCore.installPtrGuard) {
        window.HubCore.installPtrGuard(this);
      }
      if (typeof this._bindResponsiveLayout === 'function') {
        this._bindResponsiveLayout((layout) => { this._layout = layout; });
      }
      void this._fetchStatus(true);
      if (!this._pollTimer) {
        this._pollTimer = setInterval(() => {
          if (!document.hidden) void this._fetchStatus(false);
        }, 15000);
      }
      document.addEventListener('visibilitychange', this._boundVisRefresh);
    }

    // Tears down both steady/fast poll timers, listeners, and any open HubModal portals.
    disconnectedCallback() {
      if (this._pollTimer) {
        clearInterval(this._pollTimer);
        this._pollTimer = null;
      }
      this._stopFastPoll();
      if (typeof this._unbindResponsiveLayout === 'function') {
        this._unbindResponsiveLayout();
      }
      document.removeEventListener('visibilitychange', this._boundVisRefresh);
      const portals = ['games-config', 'games-edit', 'games-logs', 'games-backups', 'games-job', 'games-confirm', 'games-world'];
      if (typeof this._closePortals === 'function') {
        this._closePortals(portals);
      } else if (window.HubModal && window.HubModal.closePortal) {
        portals.forEach((id) => window.HubModal.closePortal(id, true));
      }
    }

    // === API & Utility Helpers ===

    _esc(v) {
      if (window.HubCore && window.HubCore.esc) return window.HubCore.esc(v);
      return String(v == null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    _toast(msg, tone = 'info') {
      if (window.HubCore && window.HubCore.toast) {
        window.HubCore.toast(msg, tone);
      }
    }

    // Delegates GET requests to shared HubApi with a direct fetch fallback for standalone loads.
    async _apiGet(params) {
      if (window.HubApi && window.HubApi.get) {
        return window.HubApi.get('games_hub', params);
      }
      const qs = new URLSearchParams({ action: 'games_hub', ...params, _t: String(Date.now()) });
      const r = await fetch(`/api/home_hub/status?${qs.toString()}`, { cache: 'no-store' });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      return d;
    }

    // Prefers HA WebSocket service calls for larger mutation payloads, falling back to HTTP POST.
    async _apiServiceOrPost(svcName, cmd, payload) {
      if (window.HubApi && window.HubApi.serviceOrPost) {
        return window.HubApi.serviceOrPost(this._hass, svcName, 'games_hub', cmd, payload);
      }
      const r = await fetch(`/api/home_hub/status?action=games_hub&cmd=${encodeURIComponent(cmd)}&_t=${Date.now()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
      });
      const d = await r.json();
      if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
      return d;
    }

    _initDom() {
      if (window.HubUI && window.HubUI.inject) {
        window.HubUI.inject(this.shadowRoot, EXTRA_CSS);
      } else {
        const st = document.createElement('style');
        st.textContent = EXTRA_CSS;
        this.shadowRoot.appendChild(st);
      }
      let root = this.shadowRoot.querySelector('.gs-wrap');
      if (!root) {
        root = document.createElement('div');
        root.className = 'gs-wrap';
        this.shadowRoot.appendChild(root);
      }
      root.addEventListener('click', (ev) => this._handleClick(ev));
      root.addEventListener('change', (ev) => this._handleChange(ev));
      this._render();
    }

    // === Polling & Status Synchronization ===

    // Polls every 2.5s while background jobs or VM power transitions are active,
    // also streaming live log tail updates into any open job modal.
    _startFastPoll() {
      if (this._fastPollTimer) return;
      this._fastPollTimer = setInterval(() => {
        if (document.hidden) return;
        const pveTrans = String((this._data && this._data.host && this._data.host.proxmox_vm && this._data.host.proxmox_vm.transition) || '');
        const forcePve = Boolean(this._vmBootingSince || this._vmShuttingDownSince || pveTrans);
        void this._fetchStatus(false, forcePve);
        if (this._openJobId) {
          void this._refreshOpenJob(this._openJobId);
        }
      }, 2500);
    }

    _stopFastPoll() {
      if (this._fastPollTimer) {
        clearInterval(this._fastPollTimer);
        this._fastPollTimer = null;
      }
    }

    // Fetches live host, Proxmox VM, game server, and job status; automatically toggles
    // fast polling during active jobs or VM boot/shutdown transitions (capped at 180s).
    async _fetchStatus(showSpinner = false, forcePve = false) {
      if (showSpinner && !this._data) {
        this._loading = true;
        this._render();
      }
      try {
        const params = { cmd: 'status' };
        if (forcePve) params.force = '1';
        const res = await this._apiGet(params);
        this._data = res;
        this._error = res.error || '';
        const online = Boolean(res.agent && res.agent.online);
        const pveObj = (res.host && res.host.proxmox_vm) || {};
        const pveSt = String(pveObj.status || '').toLowerCase();
        const pveTrans = String(pveObj.transition || '').toLowerCase();
        // Clear optimistic VM boot/shutdown windows once confirmed or after a 3-minute safety timeout.
        if (online) {
          this._vmBootingSince = 0;
        } else if (this._vmBootingSince && (Date.now() - this._vmBootingSince) > 180000) {
          this._vmBootingSince = 0;
        }
        if (pveSt === 'stopped') {
          this._vmShuttingDownSince = 0;
        } else if (this._vmShuttingDownSince && (Date.now() - this._vmShuttingDownSince) > 180000) {
          this._vmShuttingDownSince = 0;
        }
        const activeJobs = Number((res.kpis && res.kpis.active_jobs) || 0);
        const vmShuttingDown = pveSt !== 'stopped' && (Boolean(this._vmShuttingDownSince) || pveTrans === 'shutting_down');
        const vmBooting = !vmShuttingDown && !online && (
          Boolean(this._vmBootingSince)
          || pveTrans === 'starting'
          || pveTrans === 'rebooting'
          || (pveSt === 'running' && Boolean(res.agent && res.agent.api_key_configured))
        );
        if (activeJobs > 0 || vmBooting || vmShuttingDown) {
          this._startFastPoll();
        } else {
          this._stopFastPoll();
        }
      } catch (err) {
        this._error = err && err.message ? err.message : String(err);
      } finally {
        this._loading = false;
        this._render();
      }
    }

    // === Event Delegation & Server Actions ===

    _findGame(gid) {
      const games = (this._data && Array.isArray(this._data.games)) ? this._data.games : [];
      return games.find((g) => g.id === gid) || null;
    }

    // Single delegated click router for all [data-act] controls inside the Shadow DOM;
    // disruptive server ops ('stop', 'update') route through a confirmation dialog first.
    _handleClick(ev) {
      const btn = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (!btn) return;
      const act = btn.dataset.act;
      const gid = btn.dataset.gid || '';
      const jobId = btn.dataset.job || '';

      if (act === 'refresh') {
        void this._fetchStatus(true, true);
      } else if (act === 'vm-start') {
        void this._triggerVmPower('start');
      } else if (act === 'vm-shutdown') {
        this._openConfirmVmShutdownModal();
      } else if (act === 'config') {
        this._openConfigModal();
      } else if (act === 'add-game') {
        this._openEditGameModal(null);
      } else if (act === 'edit-game' && gid) {
        this._openEditGameModal(this._findGame(gid));
      } else if (act === 'logs' && gid) {
        void this._openLogsModal(gid);
      } else if (act === 'backups' && gid) {
        this._openBackupsModal(gid);
      } else if (act === 'new-world' && gid) {
        this._openNewWorldModal(gid);
      } else if (act === 'view-job' && jobId) {
        void this._openJobModal(jobId);
      } else if (act === 'copy-addr') {
        const addr = btn.dataset.addr || '';
        if (addr) {
          if (window.HubCore && window.HubCore.copyText) {
            void window.HubCore.copyText(addr, `Copied ${addr}`);
          } else if (navigator.clipboard) {
            void navigator.clipboard.writeText(addr);
            this._toast(`Copied ${addr}`, 'ok');
          }
        }
      } else if (act === 'copy-install') {
        const origin = window.location.origin;
        const cmd = `curl -fsSL ${origin}/local/hub/assets/install_game_server_agent.sh -o /tmp/install_game_server_agent.sh && sudo bash /tmp/install_game_server_agent.sh`;
        if (window.HubCore && window.HubCore.copyText) {
          void window.HubCore.copyText(cmd, 'Copied install command');
        }
      } else if (act === 'game-op' && gid) {
        const op = btn.dataset.op || '';
        const g = this._findGame(gid);
        if (!g || !op) return;
        if (op === 'stop' || op === 'update') {
          this._openConfirmActionModal(g, op);
        } else {
          void this._triggerGameAction(g, op);
        }
      }
    }

    // Handles pre-loaded world switcher changes on game cards.
    _handleChange(ev) {
      const sel = ev.target && ev.target.closest ? ev.target.closest('[data-world-select]') : null;
      if (!sel) return;
      const gid = sel.dataset.gid || '';
      const worldId = String(sel.value || '').trim().toLowerCase();
      const g = this._findGame(gid);
      if (!g || !worldId) return;
      void this._selectGameWorld(g, worldId);
    }

    async _selectGameWorld(game, worldId) {
      if (this._busyGameIds.has(game.id)) return;
      this._busyGameIds.add(game.id);
      this._render();
      try {
        const res = await this._apiGet({ cmd: 'select_world', game_id: game.id, world_id: worldId });
        const lbl = (res && res.label) || worldId;
        this._toast(`${game.name}: switched world to ${lbl}${res && res.restarted ? ' (restarted)' : ''}`, 'ok');
        await this._fetchStatus(false);
      } catch (err) {
        this._toast(err.message || `Failed switching world for ${game.name}`, 'err');
      } finally {
        this._busyGameIds.delete(game.id);
        this._render();
      }
    }

    // Dispatches Proxmox VE VM power transitions with a busy guard and optimistic boot/shutdown tracking.
    async _triggerVmPower(powerAction) {
      if (this._vmPowerBusy) return;
      this._vmPowerBusy = true;
      this._render();
      try {
        const res = await this._apiGet({ cmd: 'vm_power', power_action: powerAction });
        const vmName = (res && res.name) || 'Game Server VM';
        if (powerAction === 'start') {
          this._vmBootingSince = Date.now();
          this._vmShuttingDownSince = 0;
          this._toast(`Powering on ${vmName} — start individual games once online…`, 'ok');
          this._render();
          this._startFastPoll();
        } else if (powerAction === 'shutdown') {
          this._vmBootingSince = 0;
          this._vmShuttingDownSince = Date.now();
          this._toast(`Shutting down ${vmName}…`, 'info');
          this._render();
          this._startFastPoll();
        } else {
          this._toast(`Sent ${powerAction} to ${vmName}`, 'info');
        }
        await this._fetchStatus(false, true);
      } catch (err) {
        this._toast(err.message || `Failed to ${powerAction} VM`, 'err');
      } finally {
        this._vmPowerBusy = false;
        this._render();
      }
    }

    // Sends a per-game lifecycle command; auto-opens the live job modal for long-running updates/backups.
    async _triggerGameAction(game, op) {
      if (this._busyGameIds.has(game.id)) return;
      this._busyGameIds.add(game.id);
      this._render();
      try {
        const res = await this._apiGet({ cmd: 'action', game_id: game.id, game_action: op });
        const job = res.job || null;
        const labelMap = {
          start: 'Starting',
          stop: 'Stopping',
          restart: 'Restarting',
          update: 'Updating & restarting',
          backup: 'Backing up',
        };
        this._toast(`${labelMap[op] || op} ${game.name}…`, 'info');
        this._startFastPoll();
        await this._fetchStatus(false);
        if (job && job.job_id && (op === 'update' || op === 'backup')) {
          void this._openJobModal(job.job_id);
        }
      } catch (err) {
        this._toast(err.message || `Failed to ${op} ${game.name}`, 'err');
      } finally {
        this._busyGameIds.delete(game.id);
        this._render();
      }
    }

    // === Main Dashboard Renderers ===

    // Renders topbar KPIs, VM/agent readiness banners, host telemetry, game cards, and recent jobs.
    // Admin actions (Add/Edit Game, VM shutdown, Config) are gated via HubAccess.canUseGamesAdmin.
    _render() {
      const root = this.shadowRoot && this.shadowRoot.querySelector('.gs-wrap');
      if (!root) return;

      const initialLoading = !this._data;
      const d = this._data || {};
      const agent = d.agent || {};
      const host = d.host || {};
      const kpis = d.kpis || {};
      const cfg = d.config || {};
      const games = Array.isArray(d.games) ? d.games : [];
      const jobs = Array.isArray(d.jobs) ? d.jobs : [];
      const online = Boolean(agent.online);
      const hasKey = Boolean(agent.api_key_configured);
      const connected = !initialLoading && online && hasKey && !this._error;
      const isRestricted = Boolean(
        window.HubAccess && (
          typeof window.HubAccess.canUseGamesAdmin === 'function'
            ? !window.HubAccess.canUseGamesAdmin(this._hass)
            : (window.HubAccess.isRestricted && window.HubAccess.isRestricted(this._hass))
        )
      );

      const pveVm = (host && host.proxmox_vm && host.proxmox_vm.name) ? host.proxmox_vm : null;
      const pveStatus = pveVm ? String(pveVm.status || '').toLowerCase() : '';
      const pveTrans = pveVm ? String(pveVm.transition || '').toLowerCase() : '';
      const vmStopped = Boolean(pveVm && pveStatus === 'stopped');
      const vmShuttingDown = !initialLoading && !vmStopped && (Boolean(this._vmShuttingDownSince) || pveTrans === 'shutting_down');
      const vmBooting = !initialLoading && !vmShuttingDown && !online && (
        Boolean(this._vmBootingSince)
        || pveTrans === 'starting'
        || pveTrans === 'rebooting'
        || (pveStatus === 'running' && hasKey)
      );
      const hostIp = cfg.host || agent.host || (window.HubProfile && window.HubProfile.getEnv('game_server_host')) || 'Not Configured';
      const hostLabel = pveVm
        ? `${pveVm.name} (VM ${pveVm.vmid}) · ${hostIp}`
        : (host.hostname ? `${host.hostname} · ${hostIp}` : hostIp);

      const dotCls = initialLoading
        ? 'busy'
        : vmShuttingDown
          ? 'warn'
          : vmBooting
            ? 'busy'
            : vmStopped
              ? ''
              : !online
                ? 'err'
                : (!hasKey || (kpis.warning_count || 0) > 0)
                  ? 'warn'
                  : (kpis.active_jobs > 0 ? 'busy' : 'on');

      const parts = [];

      // 1. Topbar
      parts.push(`
        <div class="hub-topbar">
          <div class="gs-title-block">
            <div class="gs-emblem">🎮</div>
            <div style="min-width:0">
              <div class="gs-title">Game Servers</div>
              <div class="gs-sub">
                <span class="gs-dot ${dotCls}"></span>
                <span>${this._esc(hostLabel)}</span>
                ${initialLoading ? `<span>· Checking status…</span>` : vmStopped ? `<span>· Powered Off</span>` : vmShuttingDown ? `<span>· Shutting Down…</span>` : (vmBooting ? `<span>· Starting VM…</span>` : (host.uptime_sec ? `<span>· Up ${this._esc(fmtUptime(host.uptime_sec))}</span>` : ''))}
              </div>
            </div>
          </div>
          <div class="hub-kpi-row">
            ${initialLoading
              ? `<span class="hub-pill sky"><span class="hub-spinner" style="width:11px;height:11px"></span> Checking…</span>`
              : vmStopped
                ? `<span class="hub-pill muted">⏻ VM Off</span>`
                : vmShuttingDown
                  ? `<span class="hub-pill warn"><span class="hub-spinner" style="width:11px;height:11px"></span> Shutting Down…</span>`
                  : vmBooting
                    ? `<span class="hub-pill sky"><span class="hub-spinner" style="width:11px;height:11px"></span> Booting VM…</span>`
                    : `<span class="hub-pill ${kpis.running_games > 0 ? 'ok' : 'muted'}">▶ ${kpis.running_games || 0}/${kpis.total_games || 0} Running</span>`
            }
            ${kpis.active_jobs > 0 ? `<span class="hub-pill sky"><span class="hub-spinner" style="width:11px;height:11px"></span> ${kpis.active_jobs} Running Job${kpis.active_jobs > 1 ? 's' : ''}</span>` : ''}
            ${(kpis.warning_count || 0) > 0 ? `<span class="hub-pill warn">⚠ ${kpis.warning_count} Backup Alert${kpis.warning_count > 1 ? 's' : ''}</span>` : ''}
            ${connected && !vmShuttingDown && !isRestricted ? `<button class="hub-btn primary sm" data-act="add-game">＋ Add Game</button>` : ''}
            ${connected && !vmShuttingDown && !isRestricted && pveVm && pveVm.can_power_control ? `<button class="hub-btn danger sm" ${this._vmPowerBusy ? 'disabled' : ''} data-act="vm-shutdown">⏻ Shut Down VM</button>` : ''}
            ${!isRestricted ? `<button class="hub-btn sm" data-act="config">⚙️ Config</button>` : ''}
            <button class="hub-btn sm" data-act="refresh">${this._loading ? '⟳ Loading…' : '↻ Refresh'}</button>
          </div>
        </div>
      `);

      // 2. Initial Loading / VM Powered Off / Shutting Down / Booting / Setup Banner
      if (initialLoading) {
        parts.push(`
          <div class="hub-card" style="display:flex;align-items:center;gap:14px;padding:22px 20px">
            <span class="hub-spinner" style="width:22px;height:22px;flex-shrink:0"></span>
            <div>
              <div style="font-size:15px;font-weight:800;color:#f8fafc">Checking Game Server status…</div>
              <div style="font-size:12.5px;color:#94a3b8;margin-top:2px">Connecting to Proxmox VE and your game server host.</div>
            </div>
          </div>
        `);
      } else if (vmStopped && !online) {
        const canPower = Boolean(pveVm && pveVm.can_power_control);
        parts.push(`
          <div class="hub-card" style="display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;padding:22px 20px">
            <div style="display:flex;align-items:center;gap:14px;min-width:240px;flex:1">
              <div class="gs-game-icon" style="width:52px;height:52px;font-size:28px">💤</div>
              <div style="min-width:0">
                <div style="font-size:17px;font-weight:800;color:#f8fafc">${this._esc(pveVm.name)} Server is Powered Off</div>
                <div style="font-size:13px;color:#94a3b8;margin-top:4px;line-height:1.45">
                  Proxmox VM ${this._esc(pveVm.vmid)} (<code>${this._esc(hostIp)}</code>) is currently stopped.
                  Power it on to bring the game host online, then start whichever game server(s) you want — usually ready in ~30–45 seconds.
                </div>
                ${!canPower && !isRestricted ? `
                  <div style="font-size:12px;color:#fde68a;margin-top:8px">
                    ⚠️ Grant <code>VM.PowerMgmt</code> on <code>/vms/${this._esc(pveVm.vmid)}</code> to your Home Assistant Proxmox API token to enable 1-tap Power On.
                  </div>
                ` : ''}
              </div>
            </div>
            <div class="hub-btn-row">
              <button class="hub-btn ok" style="padding:11px 18px;font-size:14px" ${this._vmPowerBusy || !canPower ? 'disabled' : ''} data-act="vm-start">
                ${this._vmPowerBusy ? '⟳ Starting…' : '▶ Power On Server'}
              </button>
            </div>
          </div>
        `);
      } else if (vmShuttingDown) {
        parts.push(`
          <div class="gs-alert warn" style="align-items:center;padding:18px">
            <div style="display:flex;align-items:center;gap:12px;flex:1;min-width:240px">
              <span class="hub-spinner" style="width:22px;height:22px;flex-shrink:0"></span>
              <div>
                <div style="font-weight:800;font-size:14.5px">⏻ Shutting Down ${this._esc((pveVm && pveVm.name) || 'Game Server')}…</div>
                <div style="margin-top:2px;font-size:12.5px;opacity:0.9">
                  Stopping game servers and gracefully powering off ${pveVm && pveVm.vmid ? `VM ${this._esc(pveVm.vmid)}` : 'the Game Server VM'}. This page will update automatically once powered off.
                </div>
              </div>
            </div>
            <button class="hub-btn sm" data-act="refresh">↻ Check Now</button>
          </div>
        `);
      } else if (vmBooting) {
        parts.push(`
          <div class="gs-alert info" style="align-items:center;padding:18px">
            <div style="display:flex;align-items:center;gap:12px;flex:1;min-width:240px">
              <span class="hub-spinner" style="width:22px;height:22px;flex-shrink:0"></span>
              <div>
                <div style="font-weight:800;font-size:14.5px">🚀 Starting ${this._esc((pveVm && pveVm.name) || 'Game Server')}…</div>
                <div style="margin-top:2px;font-size:12.5px;opacity:0.9">
                  VM is powered on — waiting for Ubuntu and the control agent to come online. Once ready, start any game server individually below.
                </div>
              </div>
            </div>
            <button class="hub-btn sm" data-act="refresh">↻ Check Now</button>
          </div>
        `);
      } else if (!online || !hasKey) {
        const msgTitle = !online
          ? 'Game Server Agent Not Reachable Yet'
          : 'Agent Online — API Key Required';
        const msgDesc = !online
          ? `Install and start the lightweight local agent on <strong>${this._esc(cfg.host || 'your game server host')}</strong>, then paste the printed API key into <strong>Config</strong>.`
          : `The agent on <strong>${this._esc(cfg.agent_url || '')}</strong> is online! Click <strong>Configure API Key</strong> and paste the key printed by the installer.`;
        const installOrigin = this._esc(window.location.origin);
        parts.push(`
          <div class="gs-alert ${online ? 'info' : 'warn'}">
            <div style="flex:1;min-width:240px">
              <div style="font-weight:800;font-size:14px;margin-bottom:4px">${online ? '🔑' : '🛠️'} ${msgTitle}</div>
              <div>${msgDesc}</div>
              ${!online ? `
                <div class="gs-code-block">curl -fsSL ${installOrigin}/local/hub/assets/install_game_server_agent.sh -o /tmp/install_game_server_agent.sh &amp;&amp; sudo bash /tmp/install_game_server_agent.sh</div>
              ` : ''}
              ${this._error ? `<div style="margin-top:6px;font-size:12px;opacity:0.85">Detail: ${this._esc(this._error)}</div>` : ''}
            </div>
            <div class="hub-btn-row">
              ${!online ? `<button class="hub-btn sm" data-act="copy-install">📋 Copy Command</button>` : ''}
              <button class="hub-btn primary sm" data-act="config">🔑 Configure API Key</button>
            </div>
          </div>
        `);
      } else if (this._error) {
        parts.push(`
          <div class="gs-alert err">
            <div><strong>Connection Error:</strong> ${this._esc(this._error)}</div>
            <button class="hub-btn sm" data-act="config">⚙️ Config</button>
          </div>
        `);
      }

      // 3. Mount / Backup Warnings Banner
      const mountWarns = Array.isArray(kpis.mount_warnings) ? kpis.mount_warnings : [];
      if (mountWarns.length > 0) {
        parts.push(`
          <div class="gs-alert warn">
            <div style="flex:1;min-width:240px">
              <div style="font-weight:800;margin-bottom:3px">⚠️ Backup Drive Mount Warning</div>
              ${mountWarns.map((w) => `<div>• ${this._esc(w)}</div>`).join('')}
            </div>
          </div>
        `);
      }

      // 3b. One-time zero-downtime agent upgrade notice if legacy auto-boot is still enabled on host
      const hostCapsTop = (host && host.capabilities) || {};
      const autoBootGames = games.filter((g) => g.systemd && g.systemd.enabled);
      if (connected && !isRestricted && !hostCapsTop.boot_autostart_api && autoBootGames.length > 0) {
        const upgradeOrigin = this._esc(window.location.origin);
        parts.push(`
          <div class="gs-alert info">
            <div style="flex:1;min-width:240px">
              <div style="font-weight:800;margin-bottom:3px">⚡ Boot Auto-Start Still Enabled on ${autoBootGames.length} Game${autoBootGames.length > 1 ? 's' : ''}</div>
              <div>Run this zero-downtime agent update on your game host to disable boot auto-start for existing games (without stopping running servers) and enable per-game auto-boot controls:</div>
              <div class="gs-code-block">curl -fsSL ${upgradeOrigin}/local/hub/assets/install_game_server_agent.sh -o /tmp/install_game_server_agent.sh &amp;&amp; sudo bash /tmp/install_game_server_agent.sh</div>
            </div>
            <div class="hub-btn-row">
              <button class="hub-btn sm" data-act="copy-install">📋 Copy Command</button>
            </div>
          </div>
        `);
      }

      // 4. Host Telemetry Strip
      if (connected && (host.hostname || pveVm)) {
        const memPct = Number(host.mem_pct || 0);
        const memCls = memPct >= 90 ? 'err' : memPct >= 75 ? 'warn' : '';
        const gamesMemMb = Number(kpis.games_mem_mb || 0);
        const totalUsedMb = Number(host.mem_used_mb || 0);
        const osOtherMb = Math.max(0, totalUsedMb - gamesMemMb);
        const disks = Array.isArray(host.disks) ? host.disks : [];
        parts.push(`
          <div class="gs-host-grid">
            <div class="gs-metric">
              <div class="gs-metric-hd"><span>VM CPU Load</span><span>${host.cpu_count || '?'} vCPU</span></div>
              <div class="gs-metric-val">
                <span>${Number(host.load_1m || 0).toFixed(2)}</span>
                <span style="font-size:11.5px;color:#94a3b8;font-weight:700">${Number(host.load_5m || 0).toFixed(2)} · ${Number(host.load_15m || 0).toFixed(2)}</span>
              </div>
              <div class="gs-metric-sub">1m · 5m · 15m load avg</div>
              <div class="gs-bar-track"><div class="gs-bar-fill" style="width:${Math.min(100, Math.round((Number(host.load_1m || 0) / Math.max(1, Number(host.cpu_count || 1))) * 100))}%"></div></div>
            </div>
            <div class="gs-metric">
              <div class="gs-metric-hd"><span>VM RAM (Total)</span><span>${memPct.toFixed(0)}%</span></div>
              <div class="gs-metric-val">
                <span>${this._esc(fmtMem(totalUsedMb))}</span>
                <span style="font-size:11.5px;color:#94a3b8;font-weight:700">/ ${this._esc(fmtMem(host.mem_total_mb))}</span>
              </div>
              <div class="gs-metric-sub">Games: ${this._esc(fmtMem(gamesMemMb))} · OS/Other: ${this._esc(fmtMem(osOtherMb))}</div>
              <div class="gs-bar-track"><div class="gs-bar-fill ${memCls}" style="width:${Math.min(100, memPct)}%"></div></div>
            </div>
            ${disks.map((dk) => {
              const pct = Number(dk.pct || 0);
              const isRoot = dk.path === '/';
              const diskTitle = isRoot ? 'OS Disk (/)' : 'Backup Drive';
              const diskSub = isRoot
                ? 'Ubuntu OS & game installs'
                : `${dk.path}${dk.device ? ` · ${dk.device}` : ''}`;
              const mountBadge = isRoot
                ? `${pct.toFixed(0)}%`
                : (dk.is_dedicated_mount ? `<span style="color:#34d399">● Mounted</span>` : `<span style="color:#fbbf24">⚠ On /</span>`);
              const fillCls = (!isRoot && !dk.is_dedicated_mount) || pct >= 85 ? (pct >= 92 ? 'err' : 'warn') : '';
              return `
                <div class="gs-metric">
                  <div class="gs-metric-hd">
                    <span title="${this._esc(dk.device)}">${this._esc(diskTitle)}</span>
                    <span>${mountBadge}</span>
                  </div>
                  <div class="gs-metric-val">
                    <span>${Number(dk.free_gb || 0).toFixed(1)} GB free</span>
                    <span style="font-size:11.5px;color:#94a3b8;font-weight:700">${Number(dk.used_gb || 0).toFixed(1)}/${Number(dk.total_gb || 0).toFixed(1)}G</span>
                  </div>
                  <div class="gs-metric-sub" title="${this._esc(diskSub)}">${this._esc(diskSub)}</div>
                  <div class="gs-bar-track"><div class="gs-bar-fill ${fillCls}" style="width:${Math.min(100, pct)}%"></div></div>
                </div>
              `;
            }).join('')}
          </div>
        `);
      }

      // 5. Game Server Cards
      if (connected) {
        if (games.length === 0) {
          parts.push(`
            <div class="hub-card">
              <div class="hub-empty">
                No game servers configured yet. Click <strong>＋ Add Game</strong> to register your first server.
              </div>
            </div>
          `);
        } else {
          parts.push(`<div class="gs-games-grid">${games.map((g) => this._renderGameCard(g)).join('')}</div>`);
        }
      }

      // 6. Recent Activity / Jobs
      if (connected && jobs.length > 0) {
        parts.push(`
          <div class="hub-card">
            <div class="gs-sec-hd">
              <div class="gs-sec-title">📋 Recent Server Jobs</div>
              <span class="hub-pill muted">${jobs.length} recorded</span>
            </div>
            <div class="gs-jobs-list">
              ${jobs.slice(0, 10).map((j) => {
                const st = j.status || 'unknown';
                const pillCls = st === 'completed' ? 'ok' : st === 'failed' ? 'err' : 'sky';
                const dur = j.duration_sec !== null && j.duration_sec !== undefined ? `${j.duration_sec}s` : '…';
                return `
                  <div class="gs-job-row" data-act="view-job" data-job="${this._esc(j.job_id)}">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0">
                      <span class="hub-pill ${pillCls}">${this._esc(st.toUpperCase())}</span>
                      <strong>${this._esc(j.game_name || j.game_id)}</strong>
                      <span class="hub-pill purple">${this._esc((j.action || '').toUpperCase())}</span>
                    </div>
                    <div style="display:flex;align-items:center;gap:10px;font-size:12px;color:#94a3b8;font-weight:700">
                      <span>${this._esc(dur)}</span>
                      <span>${this._esc(fmtIsoShort(j.created_at))}</span>
                      <span style="color:#38bdf8">Logs →</span>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        `);
      }

      root.innerHTML = parts.join('');
    }

    // Renders an individual dedicated server card with systemd telemetry, backup health, and controls.
    _renderGameCard(g) {
      const sd = g.systemd || {};
      const bk = g.backup || {};
      const running = Boolean(sd.running);
      const actJob = g.active_job || null;
      const busy = Boolean(actJob) || this._busyGameIds.has(g.id);
      const stateLabel = actJob
        ? `${String(actJob.action || 'working').toUpperCase()}…`
        : (running ? 'RUNNING' : String(sd.active_state || 'STOPPED').toUpperCase());
      const stateCls = actJob ? 'sky' : (running ? 'ok' : (sd.active_state === 'failed' ? 'err' : 'muted'));

      const bkWarn = bk.configured && (!bk.mount_ok || bk.stale);
      const bkPillCls = !bk.configured ? 'muted' : bkWarn ? 'warn' : 'ok';
      const bkPillTxt = !bk.configured
        ? 'No Backups'
        : (!bk.mount_ok ? '⚠ Mount Issue' : (bk.stale ? '⚠ Stale' : `✓ ${fmtAgeHours(bk.newest_age_hours)}`));

      return `
        <div class="gs-game-card ${busy ? 'busy' : (running ? 'running' : '')}">
          <div class="gs-game-hd">
            <div class="gs-game-id-wrap">
              <div class="gs-game-icon">${this._esc(g.icon || '🎮')}</div>
              <div style="min-width:0">
                <div class="gs-game-name">${this._esc(g.name)}</div>
                <div class="gs-game-svc">${this._esc(g.service)}${sd.enabled ? ' · <span style="color:#fbbf24" title="Starts automatically when the game host boots">⚡ Auto-boot</span>' : ''}</div>
              </div>
            </div>
            <span class="hub-pill ${stateCls}">
              ${actJob ? '<span class="hub-spinner" style="width:10px;height:10px"></span>' : `<span class="gs-dot ${running ? 'on' : (sd.active_state === 'failed' ? 'err' : '')}"></span>`}
              ${this._esc(stateLabel)}
            </span>
          </div>

          <div class="gs-stat-grid">
            <div class="gs-stat">
              <div class="gs-stat-lbl">Uptime</div>
              <div class="gs-stat-v">${running ? this._esc(fmtUptime(sd.uptime_sec)) : 'Offline'}</div>
            </div>
            <div class="gs-stat">
              <div class="gs-stat-lbl">Game RAM</div>
              <div class="gs-stat-v">${running ? this._esc(fmtMem(sd.memory_mb)) : '—'}${running && sd.memory_mb && this._data && this._data.host && this._data.host.mem_total_mb ? ` <span style="font-size:10.5px;color:#94a3b8;font-weight:700">(${Math.round((Number(sd.memory_mb) / Number(this._data.host.mem_total_mb)) * 100)}%)</span>` : ''}</div>
            </div>
            <div class="gs-stat">
              <div class="gs-stat-lbl">${g.steam_app_id ? 'Steam App' : 'PID'}</div>
              <div class="gs-stat-v">${g.steam_app_id ? this._esc(g.steam_app_id) : (sd.pid ? `#${sd.pid}` : '—')}</div>
            </div>
          </div>

          ${g.show_connect && g.connect_address ? `
            <div class="gs-addr-row">
              <div style="display:flex;align-items:center;gap:8px;min-width:0">
                <span style="font-size:11.5px;color:#94a3b8;font-weight:700">CONNECT</span>
                <span class="gs-addr-code">${this._esc(g.connect_address)}</span>
                <span class="hub-pill muted" style="font-size:10px;padding:2px 6px">${this._esc(g.protocol || 'UDP')}</span>
              </div>
              <button class="hub-btn xs" data-act="copy-addr" data-addr="${this._esc(g.connect_address)}">📋 Copy</button>
            </div>
          ` : ''}

          ${(g.worlds && Array.isArray(g.worlds.items) && g.worlds.items.length > 0) ? `
            <div class="gs-addr-row" style="border-color:rgba(52,211,153,0.22)">
              <span style="font-size:11.5px;color:#94a3b8;font-weight:700">🌍 WORLD</span>
              <select class="hub-select" style="flex:1;min-width:150px;padding:5px 9px;font-size:12.5px" ${busy ? 'disabled' : ''} data-world-select="1" data-gid="${this._esc(g.id)}">
                ${g.worlds.items.map((w) => `
                  <option value="${this._esc(w.id)}" ${w.id === g.worlds.active ? 'selected' : ''}>${this._esc(w.label)}</option>
                `).join('')}
              </select>
              <button class="hub-btn xs ok" ${busy ? 'disabled' : ''} data-act="new-world" data-gid="${this._esc(g.id)}" title="Generate a new custom seeded world">＋ Seed</button>
            </div>
          ` : ''}

          ${bk.configured ? `
            <div class="gs-backup-box ${bkWarn ? 'warn' : ''}">
              <div class="gs-backup-row">
                <span>📦 Backups (${bk.count || 0} files · ${Number(bk.total_size_mb || 0).toFixed(1)} MB)</span>
                <span class="hub-pill ${bkPillCls}">${this._esc(bkPillTxt)}</span>
              </div>
              <div class="gs-backup-row" style="font-size:11.5px;color:#94a3b8">
                <span>${bk.cron_configured ? `⏰ Cron (${this._esc(bk.cron_owner)})` : '⏰ Cron not detected'} · Mount: ${this._esc(bk.mount_point || '?')}</span>
                <button class="hub-btn xs ghost" data-act="backups" data-gid="${this._esc(g.id)}">Inspect →</button>
              </div>
            </div>
          ` : ''}

          ${actJob ? `
            <div class="gs-active-job">
              <span style="display:flex;align-items:center;gap:8px">
                <span class="hub-spinner" style="width:13px;height:13px"></span>
                <span>Running <strong>${this._esc(actJob.action)}</strong>…</span>
              </span>
              <button class="hub-btn xs sky" data-act="view-job" data-job="${this._esc(actJob.job_id)}">Live Output →</button>
            </div>
          ` : ''}

          <div class="gs-actions">
            ${!running ? `
              <button class="hub-btn ok sm" ${busy ? 'disabled' : ''} data-act="game-op" data-gid="${this._esc(g.id)}" data-op="start">▶ Start</button>
            ` : `
              <button class="hub-btn primary sm" ${busy ? 'disabled' : ''} data-act="game-op" data-gid="${this._esc(g.id)}" data-op="restart">🔄 Restart</button>
              <button class="hub-btn danger sm" ${busy ? 'disabled' : ''} data-act="game-op" data-gid="${this._esc(g.id)}" data-op="stop">⏹ Stop</button>
            `}
            ${g.can_update ? `
              <button class="hub-btn warn sm" ${busy ? 'disabled' : ''} data-act="game-op" data-gid="${this._esc(g.id)}" data-op="update">⬆️ Update &amp; ${running ? 'Restart' : 'Start'}</button>
            ` : ''}
            ${bk.backup_script ? `
              <button class="hub-btn sm" ${busy ? 'disabled' : ''} data-act="game-op" data-gid="${this._esc(g.id)}" data-op="backup">📦 Backup</button>
            ` : ''}
            <button class="hub-btn ghost sm" data-act="logs" data-gid="${this._esc(g.id)}">📜 Logs</button>
            ${!(window.HubAccess && (typeof window.HubAccess.canUseGamesAdmin === 'function' ? !window.HubAccess.canUseGamesAdmin(this._hass) : (window.HubAccess.isRestricted && window.HubAccess.isRestricted(this._hass)))) ? `<button class="hub-btn ghost sm" data-act="edit-game" data-gid="${this._esc(g.id)}">✏️ Edit</button>` : ''}
          </div>
        </div>
      `;
    }

    // === Modals (HubModal Portals) ===

    // Confirmation dialog before gracefully shutting down the game server Proxmox VM.
    _openConfirmVmShutdownModal() {
      const pveVm = (this._data && this._data.host && this._data.host.proxmox_vm) || {};
      const vmName = pveVm.name || 'Game Server VM';
      const vmid = pveVm.vmid || 102;
      if (!window.HubModal || !window.HubModal.getPortal) {
        void this._triggerVmPower('shutdown');
        return;
      }
      const portal = window.HubModal.getPortal('games-confirm', {
        title: `⏻ Shut Down ${vmName} (VM ${vmid})`,
        maxWidth: '480px',
      });
      portal.bodyEl.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:14px">
          <div class="hub-desc-box">
            Gracefully shut down Proxmox VM <strong>${this._esc(vmName)} (VM ${this._esc(vmid)})</strong>?<br><br>
            All game servers on this VM will stop cleanly. Anyone can power it back on from this dashboard later.
          </div>
          <div class="hub-form-actions">
            <button class="hub-btn ghost" data-m="cancel">Cancel</button>
            <button class="hub-btn danger" data-m="confirm">⏻ Shut Down VM</button>
          </div>
        </div>
      `;
      portal.bodyEl.onclick = (e) => {
        const b = e.target && e.target.closest ? e.target.closest('[data-m]') : null;
        if (!b) return;
        const m = b.dataset.m;
        window.HubModal.closePortal('games-confirm');
        if (m === 'confirm') {
          void this._triggerVmPower('shutdown');
        }
      };
      portal.open();
    }

    // Confirmation dialog for player-disconnecting server actions (stop or SteamCMD update).
    _openConfirmActionModal(game, op) {
      if (!window.HubModal || !window.HubModal.getPortal) {
        void this._triggerGameAction(game, op);
        return;
      }
      const isUpdate = op === 'update';
      const running = Boolean((game.systemd || {}).running);
      const title = isUpdate
        ? `⬆️ Update & ${running ? 'Restart' : 'Start'} ${game.name}`
        : `⏹ Stop ${game.name}`;
      const updateStepText = game.update_script
        ? `Run update script <code>${this._esc(game.update_script)}</code> (world saves &amp; config are preserved)`
        : `Run <code>steamcmd</code> update${game.steam_app_id ? ` for App ID <strong>${this._esc(game.steam_app_id)}</strong>` : ''}`;
      const bodyHtml = isUpdate
        ? `<div class="hub-desc-box">This will:<br>1. <strong>Stop</strong> <code>${this._esc(game.service)}</code> (active players will be disconnected)<br>2. ${updateStepText}<br>3. <strong>Start</strong> <code>${this._esc(game.service)}</code> back up automatically</div>`
        : `<div class="hub-desc-box">Stop <code>${this._esc(game.service)}</code> now? Any connected players will be disconnected until you start the server again.</div>`;

      const portal = window.HubModal.getPortal('games-confirm', {
        title,
        maxWidth: '480px',
      });
      portal.bodyEl.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:14px">
          ${bodyHtml}
          <div class="hub-form-actions">
            <button class="hub-btn ghost" data-m="cancel">Cancel</button>
            <button class="hub-btn ${isUpdate ? 'warn' : 'danger'}" data-m="confirm">
              ${isUpdate ? '⬆️ Run Update & Restart' : '⏹ Stop Server'}
            </button>
          </div>
        </div>
      `;
      portal.bodyEl.onclick = (e) => {
        const b = e.target && e.target.closest ? e.target.closest('[data-m]') : null;
        if (!b) return;
        const m = b.dataset.m;
        window.HubModal.closePortal('games-confirm');
        if (m === 'confirm') {
          void this._triggerGameAction(game, op);
        }
      };
      portal.open();
    }

    // Configures the game-server-agent URL and stores its API key in Home Assistant secrets.yaml.
    _openConfigModal() {
      if (!window.HubModal || !window.HubModal.getPortal) return;
      const cfg = (this._data && this._data.config) || {};
      const portal = window.HubModal.getPortal('games-config', {
        title: '⚙️ Game Server Agent Config',
        maxWidth: '520px',
      });
      portal.bodyEl.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:12px">
          <div class="hub-field">
            <label>Agent URL</label>
            <input class="hub-input" id="gs-cfg-url" type="url" value="${this._esc(cfg.agent_url || cfg.default_url || '')}" placeholder="http://192.168.1.47:9147">
          </div>
          <div class="hub-field">
            <label>Agent API Key ${cfg.api_key_configured ? '(Saved in secrets.yaml — leave blank to keep)' : '(Required)'}</label>
            <input class="hub-input" id="gs-cfg-key" type="password" value="" placeholder="${cfg.api_key_configured ? '••••••••••••••••' : 'Paste Agent API Key from installer output'}">
          </div>
          <div class="hub-desc-box" style="font-size:12px;color:#94a3b8">
            The API key is saved securely into Home Assistant's <code>/config/secrets.yaml</code> under <code>game_server_api_key</code>.
          </div>
          <div class="hub-form-err" id="gs-cfg-err"></div>
          <div class="hub-form-actions">
            <button class="hub-btn ghost" data-m="cancel">Cancel</button>
            <button class="hub-btn primary" data-m="save">💾 Save &amp; Test</button>
          </div>
        </div>
      `;
      portal.bodyEl.onclick = async (e) => {
        const b = e.target && e.target.closest ? e.target.closest('[data-m]') : null;
        if (!b) return;
        if (b.dataset.m === 'cancel') {
          window.HubModal.closePortal('games-config');
          return;
        }
        if (b.dataset.m === 'save') {
          const urlVal = (portal.bodyEl.querySelector('#gs-cfg-url')?.value || '').trim();
          const keyVal = (portal.bodyEl.querySelector('#gs-cfg-key')?.value || '').trim();
          const errEl = portal.bodyEl.querySelector('#gs-cfg-err');
          if (errEl) errEl.textContent = '';
          b.disabled = true;
          try {
            const payload = { agent_url: urlVal };
            if (keyVal) payload.api_key = keyVal;
            await this._apiServiceOrPost('games_save_config', 'save_config', payload);
            this._toast('Game server agent config saved', 'ok');
            window.HubModal.closePortal('games-config');
            await this._fetchStatus(true);
          } catch (err) {
            if (errEl) errEl.textContent = err.message || String(err);
          } finally {
            b.disabled = false;
          }
        }
      };
      portal.open();
    }

    // Dual Add/Edit Game modal: supports local + live SteamCMD catalog search, automatic
    // conflict-free slug/path/port derivation, and optional 1-click VM provisioning.
    _openEditGameModal(existing) {
      if (!window.HubModal || !window.HubModal.getPortal) return;
      const g = existing || {
        id: '',
        name: '',
        icon: '🎮',
        service: '',
        user: '',
        install_dir: '',
        steam_app_id: '',
        steam_validate: true,
        update_script: '',
        port: 7777,
        protocol: 'UDP',
        show_connect: true,
        backup_script: '',
        backup_dir: '',
        backup_mount_expected: '/mnt/backups-drive',
        backup_max_age_hours: 5,
        backup_cron_pattern: '',
        notes: '',
      };
      const isEdit = Boolean(existing);
      const EDIT_MODAL_CSS = `
        .gs-cat-box {
          background: rgba(15, 23, 42, 0.78);
          border: 1px solid rgba(56, 189, 248, 0.28);
          border-radius: 14px;
          padding: 11px 12px;
          display: flex;
          flex-direction: column;
          gap: 9px;
        }
        .gs-cat-search-row {
          display: flex;
          gap: 7px;
          align-items: center;
          flex-wrap: wrap;
        }
        .gs-cat-pills {
          display: flex;
          gap: 5px;
          flex-wrap: wrap;
        }
        .gs-cat-pill {
          appearance: none;
          border: 1px solid rgba(148, 163, 184, 0.24);
          background: rgba(255, 255, 255, 0.05);
          color: #cbd5e1;
          border-radius: 999px;
          padding: 4px 10px;
          font-size: 11px;
          font-weight: 700;
          cursor: pointer;
        }
        .gs-cat-pill.active {
          background: rgba(56, 189, 248, 0.22);
          border-color: rgba(56, 189, 248, 0.55);
          color: #e0f2fe;
        }
        .gs-cat-list {
          max-height: 215px;
          overflow-y: auto;
          display: flex;
          flex-direction: column;
          gap: 6px;
          padding-right: 2px;
        }
        .gs-cat-item {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          padding: 8px 10px;
          border-radius: 11px;
          background: rgba(2, 6, 23, 0.55);
          border: 1px solid rgba(148, 163, 184, 0.18);
          cursor: pointer;
          transition: background 0.14s ease, border-color 0.14s ease;
        }
        .gs-cat-item:hover {
          background: rgba(56, 189, 248, 0.10);
          border-color: rgba(56, 189, 248, 0.44);
        }
        .gs-cat-item.picked {
          background: rgba(16, 185, 129, 0.14);
          border-color: rgba(52, 211, 153, 0.52);
        }
        .gs-cat-meta {
          display: flex;
          align-items: center;
          gap: 5px;
          flex-wrap: wrap;
          margin-top: 3px;
        }
        .gs-cat-note {
          font-size: 11px;
          color: #94a3b8;
          margin-top: 3px;
          line-height: 1.35;
        }
      `;
      const portal = window.HubModal.getPortal('games-edit', {
        title: isEdit ? `✏️ Edit ${g.name}` : '＋ Add Game Server',
        maxWidth: '720px',
        extraCss: EDIT_MODAL_CSS,
      });

      let catalogQuery = '';
      let catalogCategory = 'All';
      let catalogResults = [];
      let catalogPickedId = '';
      let catalogOnlineSearched = false;
      let catalogOnlineNote = '';
      let catalogDebounce = null;
      let pickedProvision = null;
      const existingGames = (this._data && Array.isArray(this._data.games)) ? this._data.games : [];
      const hostCaps = (this._data && this._data.host && this._data.host.capabilities) || {};
      const canProvisionOnAgent = Boolean(hostCaps.provision_api);
      let installMode = !isEdit && canProvisionOnAgent;

      portal.bodyEl.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:12px">
          ${!isEdit ? `
            <div class="gs-cat-box">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
                <div style="font-size:12px;font-weight:800;color:#bae6fd;text-transform:uppercase;letter-spacing:0.04em">
                  🔍 Search Hostable Dedicated Servers
                </div>
                <span id="ge-cat-picked" style="font-size:11.5px;font-weight:700;color:#a7f3d0"></span>
              </div>
              <div class="gs-cat-search-row">
                <input class="hub-input" id="ge-cat-q" style="flex:1;min-width:190px;padding:7px 10px;font-size:13px" placeholder="Search by game name (e.g. Palworld, Valheim, Minecraft) or Steam App ID…">
                <button class="hub-btn sky sm" type="button" id="ge-cat-online-btn" data-m="cat-online" title="Search Steam dedicated servers online and verify App ID live">🌐 Search Online</button>
              </div>
              <div class="gs-cat-pills" id="ge-cat-pills">
                ${['All', 'Survival', 'Sandbox', 'Co-op', 'Factory', 'Shooters'].map((c) => `
                  <button type="button" class="gs-cat-pill ${c === 'All' ? 'active' : ''}" data-cat="${c}">${c}</button>
                `).join('')}
              </div>
              <div class="gs-cat-list" id="ge-cat-list">
                <div class="hub-empty" style="padding:14px"><span class="hub-spinner"></span> Loading hostable games…</div>
              </div>
            </div>
          ` : ''}

          <div class="hub-form-grid">
            <div class="hub-field">
              <label>Game Name *</label>
              <input class="hub-input" id="ge-name" value="${this._esc(g.name)}" placeholder="e.g. Terraria / Palworld / Valheim">
            </div>
            <div class="hub-field">
              <label>Port &amp; Icon</label>
              <div style="display:flex;flex-wrap:wrap;gap:6px">
                <input class="hub-input" id="ge-port" type="number" min="0" max="65535" value="${this._esc(g.port || 0)}" style="flex:1 1 78px;min-width:78px">
                <select class="hub-select" id="ge-proto" style="width:86px;flex:0 0 86px">
                  <option value="UDP" ${g.protocol === 'UDP' ? 'selected' : ''}>UDP</option>
                  <option value="TCP" ${g.protocol === 'TCP' ? 'selected' : ''}>TCP</option>
                  <option value="TCP/UDP" ${g.protocol === 'TCP/UDP' ? 'selected' : ''}>TCP/UDP</option>
                </select>
                <input class="hub-input" id="ge-icon" value="${this._esc(g.icon || '🎮')}" style="width:52px;flex:0 0 52px;text-align:center">
              </div>
            </div>
            <div class="hub-field">
              <label>Stale Backup Alert (Hours)</label>
              <input class="hub-input" id="ge-bk-age" type="number" step="0.5" min="0.5" max="168" value="${this._esc(g.backup_max_age_hours || 5)}">
            </div>
          </div>
          <div id="ge-auto-paths" style="font-size:11.5px;color:#94a3b8;padding:8px 10px;border-radius:10px;background:rgba(15,23,42,0.55);border:1px solid rgba(148,163,184,0.14);line-height:1.45;word-break:break-word"></div>
          <div style="display:flex;flex-direction:column;gap:7px">
            <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;color:#cbd5e1;cursor:pointer">
              <input type="checkbox" id="ge-validate" ${g.steam_validate !== false ? 'checked' : ''}>
              Run SteamCMD with <code>validate</code> flag on updates
            </label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;color:#cbd5e1;cursor:pointer">
              <input type="checkbox" id="ge-show-connect" ${g.show_connect ? 'checked' : ''}>
              Show Connect <code>IP:Port</code> box on game card
            </label>
            <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;color:#cbd5e1;cursor:pointer">
              <input type="checkbox" id="ge-boot-autostart" ${isEdit && Boolean((g.systemd || {}).enabled) ? 'checked' : ''}>
              Auto-start this game when the game server VM boots
            </label>
          </div>
          ${!isEdit ? `
            <div class="gs-cat-box" style="border-color:rgba(52,211,153,0.34)">
              <label style="display:flex;align-items:center;gap:9px;font-size:13px;font-weight:800;color:#a7f3d0;cursor:pointer">
                <input type="checkbox" id="ge-auto-install" ${installMode ? 'checked' : ''}>
                🚀 Auto-Install &amp; Provision on Game Server VM (downloads game, creates on-demand systemd service &amp; 4h backup cron — never touches Dragonwilds)
              </label>
              <div id="ge-port-warn" style="font-size:12px;font-weight:700;color:#fde68a;display:none"></div>
              <div id="ge-prov-fields" style="display:${installMode ? 'flex' : 'none'};flex-direction:column;gap:9px;margin-top:4px">
                <div class="hub-form-grid">
                  <div class="hub-field">
                    <label>Server Display Name</label>
                    <input class="hub-input" id="ge-srv-name" value="" placeholder="e.g. Home Valheim Server">
                  </div>
                  <div class="hub-field">
                    <label>World / Save Name</label>
                    <input class="hub-input" id="ge-world-name" value="MainWorld" placeholder="MainWorld">
                  </div>
                  <div class="hub-field">
                    <label>Server Password (optional)</label>
                    <input class="hub-input" id="ge-srv-pass" type="password" value="" placeholder="Optional join password">
                  </div>
                  <div class="hub-field">
                    <label>Max Players</label>
                    <input class="hub-input" id="ge-max-players" type="number" min="1" max="100" value="8">
                  </div>
                </div>
                <div style="display:flex;flex-wrap:wrap;gap:14px">
                  <label style="display:flex;align-items:center;gap:7px;font-size:12px;font-weight:700;color:#cbd5e1;cursor:pointer">
                    <input type="checkbox" id="ge-setup-cron" checked>
                    Create <code>backup.sh</code> &amp; 4-hour cron job
                  </label>
                  <label style="display:flex;align-items:center;gap:7px;font-size:12px;font-weight:700;color:#cbd5e1;cursor:pointer">
                    <input type="checkbox" id="ge-auto-start">
                    Start game server right after install
                  </label>
                </div>
                <div id="ge-prov-note" style="font-size:11.5px;color:#94a3b8"></div>
              </div>
            </div>
          ` : ''}
          <div class="hub-form-err" id="ge-err"></div>
          <div class="hub-form-actions" style="justify-content:space-between">
            <div>
              ${isEdit ? `<button class="hub-btn danger sm" data-m="delete">🗑️ Remove Game</button>` : ''}
            </div>
            <div class="hub-btn-row">
              <button class="hub-btn ghost" data-m="cancel">Cancel</button>
              <button class="hub-btn primary" id="ge-save-btn" data-m="save">${!isEdit && installMode ? '🚀 Install &amp; Add Game' : '💾 Save Game'}</button>
            </div>
          </div>
        </div>
      `;

      // Increments preferredPort until it finds a port unused by other registered games.
      const resolveAvailablePort = (preferredPort, excludeId = '') => {
        const base = Number.parseInt(preferredPort, 10) || 0;
        if (base <= 0) return { port: 0, conflict: null };
        const excl = String(excludeId || '').trim().toLowerCase();
        const usedPorts = new Set();
        let conflict = null;
        for (const eg of existingGames) {
          const egId = String(eg.id || '').trim().toLowerCase();
          if (excl && egId === excl) continue;
          const ep = Number(eg.port || 0);
          if (ep > 0) {
            usedPorts.add(ep);
            if (ep === base && !conflict) conflict = eg;
          }
        }
        let next = base;
        while (usedPorts.has(next) && next < 65535) next++;
        return { port: next, conflict };
      };

      const renderCatalogResults = (errText = '') => {
        const listEl = portal.bodyEl.querySelector('#ge-cat-list');
        if (!listEl) return;
        if (!catalogResults.length) {
          if (catalogOnlineSearched) {
            listEl.innerHTML = `
              <div class="hub-empty" style="padding:14px;text-align:left">
                <div style="font-weight:800;color:#f8fafc">No official dedicated server found online${catalogQuery ? ` for "${this._esc(catalogQuery)}"` : ''}.</div>
                ${catalogOnlineNote ? `<div style="margin-top:6px;font-size:12px;color:#cbd5e1;line-height:1.45">${this._esc(catalogOnlineNote)}</div>` : ''}
                ${errText ? `<div class="hub-form-err" style="margin-top:6px">${this._esc(errText)}</div>` : ''}
                <div style="margin-top:7px;font-size:11.5px;color:#94a3b8">Tip: You can paste a numeric SteamCMD Dedicated Server App ID to verify it directly, or uncheck Auto-Install below to register a custom/Docker server manually.</div>
              </div>
            `;
            return;
          }
          listEl.innerHTML = `
            <div class="hub-empty" style="padding:14px">
              No local matches${catalogQuery ? ` for "${this._esc(catalogQuery)}"` : ''}.
              ${catalogQuery ? `<div style="margin-top:6px">Click <strong>🌐 Search Online</strong> to look up &amp; verify SteamCMD Dedicated Server IDs live.</div>` : ''}
              ${errText ? `<div class="hub-form-err" style="margin-top:6px">${this._esc(errText)}</div>` : ''}
            </div>
          `;
          return;
        }
        listEl.innerHTML = catalogResults.map((item, idx) => {
          const plat = item.platform || 'Linux Native';
          const platCls = plat.includes('Linux') ? 'ok' : plat.includes('Java') ? 'sky' : 'warn';
          const appTxt = item.steam_app_id ? `SteamCMD ${item.steam_app_id}` : 'Non-Steam';
          const picked = catalogPickedId && catalogPickedId === item.id;
          const alreadyInstalled = existingGames.some((eg) => String(eg.id || '').toLowerCase() === String(item.id || '').toLowerCase());
          const rawPort = Number(item.default_port || item.port || 0);
          const resolved = alreadyInstalled ? { port: rawPort, conflict: null } : resolveAvailablePort(rawPort, item.id);
          const displayPort = resolved.port || Number(item.suggested_port || rawPort || 0);
          const bumped = !alreadyInstalled && rawPort > 0 && displayPort !== rawPort;
          return `
            <div class="gs-cat-item ${picked ? 'picked' : ''}" data-pick-idx="${idx}">
              <div style="display:flex;align-items:flex-start;gap:9px;min-width:0;flex:1">
                <span style="font-size:20px;line-height:1.1;flex-shrink:0">${this._esc(item.icon || '🎮')}</span>
                <div style="min-width:0;flex:1">
                  <div style="font-size:13px;font-weight:800;color:#f8fafc">${this._esc(item.name)}</div>
                  <div class="gs-cat-meta">
                    ${alreadyInstalled ? `<span class="hub-pill ok" style="font-size:10px;padding:2px 7px">✓ Installed</span>` : ''}
                    <span class="hub-pill ${item.steam_app_id ? 'purple' : 'muted'}" style="font-size:10px;padding:2px 7px">${this._esc(appTxt)}</span>
                    <span class="hub-pill ${platCls}" style="font-size:10px;padding:2px 7px">${this._esc(plat)}</span>
                    ${displayPort ? `<span class="hub-pill ${bumped ? 'sky' : 'muted'}" style="font-size:10px;padding:2px 7px" title="${bumped ? `Default ${rawPort} is already in use — auto-selected next free port ${displayPort}` : ''}">${displayPort} ${this._esc(item.protocol || 'UDP')}${bumped ? ' (next free)' : ''}</span>` : ''}
                    ${item.min_ram_gb ? `<span class="hub-pill muted" style="font-size:10px;padding:2px 7px">~${item.min_ram_gb}G RAM</span>` : ''}
                    ${item.source === 'steamcmd_live' ? `<span class="hub-pill ok" style="font-size:10px;padding:2px 7px">✓ SteamCMD Live</span>` : ''}
                  </div>
                  ${item.notes ? `<div class="gs-cat-note">${this._esc(item.notes)}</div>` : ''}
                </div>
              </div>
              <button type="button" class="hub-btn xs ${picked ? 'ok' : 'primary'}" data-pick-idx="${idx}">${picked ? '✓ Applied' : 'Use →'}</button>
            </div>
          `;
        }).join('');
      };

      const runCatalogSearch = async (online = false) => {
        const listEl = portal.bodyEl.querySelector('#ge-cat-list');
        const onlineBtn = portal.bodyEl.querySelector('#ge-cat-online-btn');
        if (online && listEl) {
          listEl.innerHTML = `<div class="hub-empty" style="padding:14px"><span class="hub-spinner"></span> Searching &amp; verifying SteamCMD servers online…</div>`;
        }
        if (onlineBtn) onlineBtn.disabled = true;
        try {
          const res = await this._apiGet({
            cmd: 'catalog',
            q: catalogQuery,
            category: catalogCategory,
            online: online ? '1' : '0',
          });
          catalogResults = Array.isArray(res.results) ? res.results : [];
          catalogOnlineSearched = Boolean(res.online_searched);
          catalogOnlineNote = String(res.online_note || '');
          renderCatalogResults(res.online_error || '');
        } catch (err) {
          if (listEl) {
            listEl.innerHTML = `<div class="hub-form-err" style="padding:8px">${this._esc(err.message || String(err))}</div>`;
          }
        } finally {
          if (onlineBtn) onlineBtn.disabled = false;
        }
      };

      const slugifyName = (raw) => {
        const dashed = String(raw || '')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-');
        let start = 0;
        let end = dashed.length;
        while (start < end && dashed[start] === '-') start += 1;
        while (end > start && dashed[end - 1] === '-') end -= 1;
        return dashed.slice(start, end).slice(0, 44);
      };

      // Derives a unique slug that avoids colliding with existing game IDs, systemd units, or /opt dirs.
      const resolveUniqueSlug = (baseRaw) => {
        const base = slugifyName(baseRaw);
        if (!base || isEdit) return base;
        const usedIds = new Set(existingGames.map((eg) => String(eg.id || '').trim().toLowerCase()));
        const usedSvcs = new Set(existingGames.map((eg) => String(eg.service || '').trim().toLowerCase()));
        const usedDirs = new Set(existingGames.map((eg) => String(eg.install_dir || '').trim().toLowerCase()));
        let cand = base;
        let n = 2;
        while (
          usedIds.has(cand)
          || usedSvcs.has(`${cand}.service`)
          || usedDirs.has(`/opt/${cand}`)
        ) {
          cand = `${base}-${n}`.slice(0, 48);
          n += 1;
        }
        return cand;
      };

      const autoSpec = {
        id: isEdit ? String(g.id || '') : '',
        service: String(g.service || ''),
        user: String(g.user || ''),
        install_dir: String(g.install_dir || ''),
        steam_app_id: String(g.steam_app_id || ''),
        update_script: String(g.update_script || ''),
        backup_script: String(g.backup_script || ''),
        backup_dir: String(g.backup_dir || ''),
        backup_mount_expected: String(g.backup_mount_expected || '/mnt/backups-drive'),
      };

      const renderAutoPaths = () => {
        const el = portal.bodyEl.querySelector('#ge-auto-paths');
        if (!el) return;
        if (!autoSpec.service && !autoSpec.install_dir) {
          el.textContent = 'Auto-managed paths: pick a game above or type a name to generate conflict-free service, install, and backup paths.';
          return;
        }
        const parts = [];
        if (autoSpec.service) parts.push(`Service: <code>${this._esc(autoSpec.service)}</code>`);
        if (autoSpec.install_dir) parts.push(`Dir: <code>${this._esc(autoSpec.install_dir)}</code>`);
        if (autoSpec.steam_app_id) parts.push(`SteamCMD: <code>${this._esc(autoSpec.steam_app_id)}</code>`);
        if (autoSpec.backup_dir) parts.push(`Backups: <code>${this._esc(autoSpec.backup_dir)}</code>`);
        el.innerHTML = `🔒 <strong>Auto-managed:</strong> ${parts.join(' · ')}`;
      };

      const syncDerivedFromSlug = (rawSlug, { steamAppId = null } = {}) => {
        if (isEdit) return;
        const slug = resolveUniqueSlug(rawSlug);
        const rawMount = (autoSpec.backup_mount_expected || '/mnt/backups-drive').trim();
        let mountEnd = rawMount.length;
        while (mountEnd > 0 && rawMount[mountEnd - 1] === '/') mountEnd -= 1;
        const mountBase = rawMount.slice(0, mountEnd) || '/mnt/backups-drive';
        autoSpec.id = slug;
        autoSpec.service = slug ? `${slug}.service` : '';
        autoSpec.user = '';
        autoSpec.install_dir = slug ? `/opt/${slug}` : '';
        autoSpec.backup_script = slug ? `/opt/${slug}/backup.sh` : '';
        autoSpec.backup_dir = slug ? `${mountBase}/${slug}_backups` : '';
        autoSpec.backup_mount_expected = mountBase;
        if (steamAppId !== null) autoSpec.steam_app_id = String(steamAppId || '');
        renderAutoPaths();
      };

      // Populates form fields, auto-managed paths, next free port, and provisioning hints from a catalog template.
      const applyTemplate = (tpl) => {
        if (!tpl) return;
        const setVal = (sel, v) => {
          const el = portal.bodyEl.querySelector(sel);
          if (el) el.value = v == null ? '' : String(v);
        };
        setVal('#ge-name', tpl.name || '');
        if (!isEdit) {
          autoSpec.update_script = '';
          autoSpec.backup_mount_expected = tpl.backup_mount_expected || '/mnt/backups-drive';
          syncDerivedFromSlug(tpl.id || tpl.name || '', { steamAppId: tpl.steam_app_id || '' });
        }
        const rawPort = Number(tpl.default_port || tpl.port || 0);
        const resolvedPort = !isEdit ? resolveAvailablePort(rawPort, autoSpec.id) : { port: rawPort, conflict: null };
        const finalPort = resolvedPort.port || rawPort || 0;
        setVal('#ge-port', finalPort);
        setVal('#ge-proto', tpl.protocol || 'UDP');
        setVal('#ge-icon', tpl.icon || '🎮');
        const showConnEl = portal.bodyEl.querySelector('#ge-show-connect');
        if (showConnEl) showConnEl.checked = Boolean(tpl.show_connect);
        g.notes = tpl.notes || '';
        catalogPickedId = tpl.id || '';
        pickedProvision = tpl.provision || null;
        if (!isEdit) {
          setVal('#ge-srv-name', `Home ${tpl.name || 'Game'} Server`);
          const autoBox = portal.bodyEl.querySelector('#ge-auto-install');
          if (autoBox && pickedProvision) {
            installMode = Boolean(pickedProvision.auto_installable);
            autoBox.checked = installMode;
            syncProvisionUi();
          }
          checkPortConflictUi();
          if (resolvedPort.conflict && finalPort !== rawPort) {
            const warnEl = portal.bodyEl.querySelector('#ge-port-warn');
            if (warnEl) {
              warnEl.style.display = 'block';
              warnEl.style.color = '#7dd3fc';
              warnEl.innerHTML = `✓ Auto-assigned unused port <strong>${finalPort}</strong> (default ${rawPort} is already used by <strong>${this._esc(resolvedPort.conflict.name)}</strong>).`;
            }
          }
        }
        const pickedEl = portal.bodyEl.querySelector('#ge-cat-picked');
        if (pickedEl) {
          pickedEl.textContent = `✓ Filled: ${tpl.name}${tpl.steam_app_id ? ` (App ID ${tpl.steam_app_id})` : ''}${finalPort && finalPort !== rawPort ? ` · Port ${finalPort}` : ''}`;
        }
        renderCatalogResults();
        this._toast(`Applied ${tpl.name}${finalPort && finalPort !== rawPort ? ` (auto-assigned port ${finalPort})` : ' template'}`, 'ok');
      };

      const checkPortConflictUi = () => {
        if (isEdit) return;
        const warnEl = portal.bodyEl.querySelector('#ge-port-warn');
        const portEl = portal.bodyEl.querySelector('#ge-port');
        if (!warnEl || !portEl) return;
        const p = Number.parseInt(portEl.value, 10) || 0;
        const resolved = resolveAvailablePort(p);
        if (resolved.conflict) {
          warnEl.style.display = 'block';
          warnEl.style.color = '';
          warnEl.innerHTML = `⚠️ Port <strong>${p}</strong> is already used by <strong>${this._esc(resolved.conflict.name)}</strong>. <button type="button" class="hub-btn xs warn" data-bump-port="${resolved.port}" style="margin-left:6px">Use ${resolved.port} instead</button>`;
        } else {
          warnEl.style.display = 'none';
          warnEl.style.color = '';
          warnEl.innerHTML = '';
        }
      };

      const syncProvisionUi = () => {
        if (isEdit) return;
        const fieldsEl = portal.bodyEl.querySelector('#ge-prov-fields');
        const saveBtn = portal.bodyEl.querySelector('#ge-save-btn');
        const noteEl = portal.bodyEl.querySelector('#ge-prov-note');
        if (fieldsEl) fieldsEl.style.display = installMode ? 'flex' : 'none';
        if (saveBtn) saveBtn.textContent = installMode ? '🚀 Install & Add Game' : '💾 Save Game';
        if (noteEl) {
          const m = (pickedProvision && pickedProvision.method) || 'steamcmd_linux';
          if (m === 'manual' && !autoSpec.steam_app_id) {
            noteEl.textContent = 'ℹ️ Manual-install game — uncheck Auto-Install to save it, or choose a SteamCMD / built-in auto-install game.';
          } else if (m === 'docker' && !hostCaps.docker) {
            noteEl.textContent = '⚠️ Windows/Proton server uses Docker, which is not yet installed on the Game Server VM (install docker.io first, or pick a Linux Native game).';
          } else if (m === 'paper_mc' && !hostCaps.java) {
            noteEl.textContent = '⚠️ Minecraft Java requires OpenJDK 21 on the Game Server VM (sudo apt install -y openjdk-21-jre-headless).';
          } else if (!canProvisionOnAgent) {
            noteEl.textContent = 'ℹ️ Restart game-server-agent.service on the Game Server VM (sudo systemctl restart game-server-agent.service) to enable 1-Click Auto-Install.';
          } else {
            noteEl.textContent = `Provision method: ${m} · Safe: does not stop or alter Dragonwilds.`;
          }
        }
      };

      renderAutoPaths();
      if (!isEdit) {
        const autoBox = portal.bodyEl.querySelector('#ge-auto-install');
        if (autoBox) {
          autoBox.addEventListener('change', () => {
            installMode = Boolean(autoBox.checked);
            syncProvisionUi();
          });
        }
        const portInput = portal.bodyEl.querySelector('#ge-port');
        if (portInput) {
          portInput.addEventListener('input', checkPortConflictUi);
        }
        syncProvisionUi();
        checkPortConflictUi();
        const nameInput = portal.bodyEl.querySelector('#ge-name');
        if (nameInput) {
          nameInput.addEventListener('input', () => {
            syncDerivedFromSlug(nameInput.value);
          });
        }

        const qInput = portal.bodyEl.querySelector('#ge-cat-q');
        if (qInput) {
          qInput.addEventListener('input', () => {
            catalogQuery = qInput.value.trim();
            if (catalogDebounce) clearTimeout(catalogDebounce);
            catalogDebounce = setTimeout(() => { void runCatalogSearch(false); }, 180);
          });
          qInput.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') {
              ev.preventDefault();
              catalogQuery = qInput.value.trim();
              void runCatalogSearch(true);
            }
          });
        }
        void runCatalogSearch(false);
      }

      portal.bodyEl.onclick = async (e) => {
        const catPill = e.target && e.target.closest ? e.target.closest('[data-cat]') : null;
        if (catPill) {
          catalogCategory = catPill.dataset.cat || 'All';
          portal.bodyEl.querySelectorAll('[data-cat]').forEach((p) => {
            p.classList.toggle('active', p.dataset.cat === catalogCategory);
          });
          void runCatalogSearch(false);
          return;
        }
        const pickEl = e.target && e.target.closest ? e.target.closest('[data-pick-idx]') : null;
        if (pickEl) {
          const idx = Number.parseInt(pickEl.dataset.pickIdx, 10);
          if (!Number.isNaN(idx) && catalogResults[idx]) {
            applyTemplate(catalogResults[idx]);
          }
          return;
        }
        const bumpBtn = e.target && e.target.closest ? e.target.closest('[data-bump-port]') : null;
        if (bumpBtn) {
          const portEl = portal.bodyEl.querySelector('#ge-port');
          if (portEl) {
            portEl.value = bumpBtn.dataset.bumpPort;
            checkPortConflictUi();
          }
          return;
        }
        const b = e.target && e.target.closest ? e.target.closest('[data-m]') : null;
        if (!b) return;
        const errEl = portal.bodyEl.querySelector('#ge-err');
        if (errEl) errEl.textContent = '';

        if (b.dataset.m === 'cat-online') {
          const qInput = portal.bodyEl.querySelector('#ge-cat-q');
          catalogQuery = (qInput ? qInput.value : catalogQuery).trim();
          if (!catalogQuery) {
            this._toast('Type a game name or Steam App ID first', 'info');
            return;
          }
          void runCatalogSearch(true);
          return;
        }
        if (b.dataset.m === 'cancel') {
          window.HubModal.closePortal('games-edit');
          return;
        }
        if (b.dataset.m === 'delete' && isEdit) {
          // Two-tap guard prevents accidental removal from the dashboard registry.
          if (b.dataset.confirmed !== '1') {
            b.dataset.confirmed = '1';
            b.textContent = '⚠️ Tap Again to Confirm Remove';
            return;
          }
          b.disabled = true;
          try {
            await this._apiGet({ cmd: 'delete_game', game_id: g.id });
            this._toast(`Removed ${g.name} from dashboard`, 'ok');
            window.HubModal.closePortal('games-edit');
            await this._fetchStatus(false);
          } catch (err) {
            if (errEl) errEl.textContent = err.message || String(err);
          } finally {
            b.disabled = false;
          }
          return;
        }
        if (b.dataset.m === 'save') {
          const val = (sel) => (portal.bodyEl.querySelector(sel)?.value || '').trim();
          const nameStr = val('#ge-name');
          if (!isEdit && !autoSpec.id && nameStr) {
            syncDerivedFromSlug(nameStr);
          }
          const gameObj = {
            id: isEdit ? String(g.id || '') : autoSpec.id,
            name: nameStr,
            icon: val('#ge-icon') || '🎮',
            service: autoSpec.service,
            user: autoSpec.user,
            install_dir: autoSpec.install_dir,
            steam_app_id: autoSpec.steam_app_id,
            steam_validate: Boolean(portal.bodyEl.querySelector('#ge-validate')?.checked),
            update_script: autoSpec.update_script,
            port: Number.parseInt(val('#ge-port'), 10) || 0,
            protocol: val('#ge-proto') || 'UDP',
            show_connect: Boolean(portal.bodyEl.querySelector('#ge-show-connect')?.checked),
            backup_script: autoSpec.backup_script,
            backup_dir: autoSpec.backup_dir,
            backup_mount_expected: autoSpec.backup_mount_expected,
            backup_max_age_hours: Number.parseFloat(val('#ge-bk-age')) || 5,
            backup_cron_pattern: g.backup_cron_pattern || '',
            notes: g.notes || '',
          };
          b.disabled = true;
          try {
            if (!isEdit && installMode) {
              const provMethod = (pickedProvision && pickedProvision.method && pickedProvision.method !== 'manual')
                ? pickedProvision.method
                : (gameObj.steam_app_id ? 'steamcmd_linux' : '');
              const provPayload = {
                game: gameObj,
                method: provMethod,
                exec_start: (pickedProvision && pickedProvision.exec_start) || '',
                save_subdir: (pickedProvision && pickedProvision.save_subdir) || 'saves',
                docker_image: (pickedProvision && pickedProvision.docker_image) || '',
                server_name: val('#ge-srv-name') || `Home ${gameObj.name || gameObj.id} Server`,
                world_name: val('#ge-world-name') || 'MainWorld',
                password: val('#ge-srv-pass') || '',
                max_players: Number.parseInt(val('#ge-max-players'), 10) || 8,
                ram_gb: 8,
                setup_backup_cron: Boolean(portal.bodyEl.querySelector('#ge-setup-cron')?.checked),
                auto_start: Boolean(portal.bodyEl.querySelector('#ge-auto-start')?.checked),
                boot_autostart: Boolean(portal.bodyEl.querySelector('#ge-boot-autostart')?.checked),
              };
              const res = await this._apiServiceOrPost('games_provision_game', 'provision_game', provPayload);
              this._toast(`Installing ${gameObj.name || gameObj.id} on Game Server VM…`, 'ok');
              window.HubModal.closePortal('games-edit');
              this._startFastPoll();
              await this._fetchStatus(false);
              if (res && res.job && res.job.job_id) {
                void this._openJobModal(res.job.job_id);
              }
            } else {
              await this._apiServiceOrPost('games_save_game', 'save_game', { game: gameObj });
              const wantBoot = Boolean(portal.bodyEl.querySelector('#ge-boot-autostart')?.checked);
              const prevBoot = Boolean((g.systemd || {}).enabled);
              if (isEdit && wantBoot !== prevBoot) {
                await this._apiGet({ cmd: 'autostart', game_id: g.id, enabled: wantBoot ? '1' : '0' });
              }
              this._toast(`Saved ${gameObj.name || gameObj.id}`, 'ok');
              window.HubModal.closePortal('games-edit');
              await this._fetchStatus(false);
            }
          } catch (err) {
            if (errEl) errEl.textContent = err.message || String(err);
          } finally {
            b.disabled = false;
          }
        }
      };
      portal.open();
    }

    // Opens a focused modal to generate a new custom seeded world alongside the pre-loaded worlds.
    _openNewWorldModal(gid) {
      if (!window.HubModal || !window.HubModal.getPortal) return;
      const g = this._findGame(gid);
      if (!g) return;
      const isTerraria = String(g.id || '').toLowerCase().startsWith('terraria');
      const portal = window.HubModal.getPortal('games-world', {
        title: `🌱 New Seeded World · ${g.name}`,
        maxWidth: '520px',
      });
      const genSeed = () => {
        const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        let out = '';
        for (let i = 0; i < (isTerraria ? 8 : 5); i += 1) {
          out += chars[Math.floor(Math.random() * chars.length)];
        }
        return out;
      };
      portal.bodyEl.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:12px">
          <div class="hub-desc-box" style="font-size:12.5px;color:#cbd5e1">
            Adds a brand-new world to <strong>${this._esc(g.name)}</strong>'s <strong>🌍 World</strong> switcher without affecting your existing worlds or saves.
          </div>
          <div class="hub-form-grid">
            <div class="hub-field">
              <label>World Name *</label>
              <input class="hub-input" id="gw-name" value="" placeholder="e.g. FamilyWorld2">
            </div>
            <div class="hub-field">
              <label>World Seed (blank = random)</label>
              <div style="display:flex;gap:6px">
                <input class="hub-input" id="gw-seed" value="" placeholder="${isTerraria ? 'e.g. skyblock or custom' : 'e.g. Florida or 5-char seed'}" style="flex:1;min-width:0">
                <button type="button" class="hub-btn sm" data-m="gen-seed" title="Generate a random seed">🎲</button>
              </div>
            </div>
            ${isTerraria ? `
              <div class="hub-field">
                <label>World Size</label>
                <select class="hub-select" id="gw-size">
                  <option value="1">Small</option>
                  <option value="2" selected>Medium</option>
                  <option value="3">Large</option>
                </select>
              </div>
              <div class="hub-field">
                <label>Difficulty</label>
                <select class="hub-select" id="gw-diff">
                  <option value="0" selected>Classic (Normal)</option>
                  <option value="1">Expert</option>
                  <option value="2">Master</option>
                  <option value="3">Journey</option>
                </select>
              </div>
            ` : ''}
          </div>
          <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:700;color:#cbd5e1;cursor:pointer">
            <input type="checkbox" id="gw-activate" checked>
            Switch to this world immediately
          </label>
          <div class="hub-form-err" id="gw-err"></div>
          <div class="hub-form-actions">
            <button class="hub-btn ghost" data-m="cancel">Cancel</button>
            <button class="hub-btn ok" data-m="create">🌱 Create World</button>
          </div>
        </div>
      `;
      portal.bodyEl.onclick = async (e) => {
        const b = e.target && e.target.closest ? e.target.closest('[data-m]') : null;
        if (!b) return;
        const m = b.dataset.m;
        const errEl = portal.bodyEl.querySelector('#gw-err');
        if (errEl) errEl.textContent = '';
        if (m === 'cancel') {
          window.HubModal.closePortal('games-world');
          return;
        }
        if (m === 'gen-seed') {
          const seedEl = portal.bodyEl.querySelector('#gw-seed');
          const nameEl = portal.bodyEl.querySelector('#gw-name');
          const s = genSeed();
          if (seedEl) seedEl.value = s;
          if (nameEl && !nameEl.value.trim()) nameEl.value = `World_${s}`;
          return;
        }
        if (m === 'create') {
          const wName = (portal.bodyEl.querySelector('#gw-name')?.value || '').trim();
          const wSeed = (portal.bodyEl.querySelector('#gw-seed')?.value || '').trim();
          if (!wName) {
            if (errEl) errEl.textContent = 'Please enter a world name.';
            return;
          }
          const payload = {
            game_id: g.id,
            world_name: wName,
            world_seed: wSeed,
            world_size: Number.parseInt(portal.bodyEl.querySelector('#gw-size')?.value || '2', 10) || 2,
            world_difficulty: Number.parseInt(portal.bodyEl.querySelector('#gw-diff')?.value || '0', 10) || 0,
            activate: Boolean(portal.bodyEl.querySelector('#gw-activate')?.checked),
          };
          b.disabled = true;
          try {
            const res = await this._apiServiceOrPost('games_create_world', 'create_world', payload);
            this._toast(`Created ${g.name} world: ${(res && res.label) || wName}`, 'ok');
            window.HubModal.closePortal('games-world');
            await this._fetchStatus(false);
          } catch (err) {
            if (errEl) errEl.textContent = err.message || String(err);
          } finally {
            b.disabled = false;
          }
        }
      };
      portal.open();
    }

    // Opens a live-refreshable journalctl log viewer with selectable tail sizes (50/150/300 lines).
    async _openLogsModal(gid) {
      if (!window.HubModal || !window.HubModal.getPortal) return;
      const g = this._findGame(gid);
      if (!g) return;
      this._openLogGameId = gid;
      const portal = window.HubModal.getPortal('games-logs', {
        title: `📜 ${g.name} — Service Logs`,
        maxWidth: '860px',
      });
      const renderLogs = (text, loading = false, err = '') => {
        portal.bodyEl.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:10px">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
              <span class="hub-pill muted">${this._esc(g.service)}</span>
              <div class="hub-btn-row">
                ${[50, 150, 300].map((n) => `
                  <button class="hub-btn xs ${this._openLogLines === n ? 'primary' : 'ghost'}" data-lines="${n}">${n} lines</button>
                `).join('')}
                <button class="hub-btn xs" data-refresh-logs="1">${loading ? '⟳…' : '↻ Refresh'}</button>
              </div>
            </div>
            ${err ? `<div class="hub-form-err">${this._esc(err)}</div>` : ''}
            <pre class="hub-desc-box" style="max-height:60vh;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.45;margin:0">${this._esc(loading && !text ? 'Loading journalctl logs…' : (text || '(No log lines returned)'))}</pre>
          </div>
        `;
        const pre = portal.bodyEl.querySelector('pre');
        if (pre) pre.scrollTop = pre.scrollHeight;
      };

      const fetchLogs = async () => {
        renderLogs('', true, '');
        try {
          const res = await this._apiGet({ cmd: 'logs', game_id: gid, lines: this._openLogLines });
          renderLogs(res.logs || '', false, '');
        } catch (err) {
          renderLogs('', false, err.message || String(err));
        }
      };

      portal.bodyEl.onclick = (e) => {
        const lBtn = e.target && e.target.closest ? e.target.closest('[data-lines]') : null;
        if (lBtn) {
          this._openLogLines = Number.parseInt(lBtn.dataset.lines, 10) || 150;
          void fetchLogs();
          return;
        }
        if (e.target && e.target.closest && e.target.closest('[data-refresh-logs]')) {
          void fetchLogs();
        }
      };
      portal.open();
      await fetchLogs();
    }

    // Displays backup mount health, cron detection, recent archives, and an on-demand backup trigger.
    _openBackupsModal(gid) {
      if (!window.HubModal || !window.HubModal.getPortal) return;
      const g = this._findGame(gid);
      if (!g) return;
      const bk = g.backup || {};
      const files = Array.isArray(bk.recent_files) ? bk.recent_files : [];
      const portal = window.HubModal.getPortal('games-backups', {
        title: `📦 ${g.name} — Backups`,
        maxWidth: '680px',
      });
      portal.bodyEl.innerHTML = `
        <div style="display:flex;flex-direction:column;gap:12px">
          ${!bk.mount_ok ? `
            <div class="hub-desc-box" style="border-color:rgba(251,191,36,0.5);background:rgba(245,158,11,0.12);color:#fef3c7">
              <strong>⚠️ Mount Warning:</strong> ${this._esc(bk.mount_warning || 'Expected backup drive is not mounted!')}
            </div>
          ` : ''}
          <div class="hub-ctrl-group">
            <div class="hub-meta-row">
              <span class="hub-pill ${bk.mount_ok ? 'ok' : 'warn'}">Mount: ${this._esc(bk.mount_point || 'Unknown')} (${this._esc(bk.mount_device || '—')})</span>
              <span class="hub-pill ${bk.cron_configured ? 'ok' : 'warn'}">${bk.cron_configured ? `Cron (${this._esc(bk.cron_owner)})` : 'Cron Missing'}</span>
              <span class="hub-pill sky">${bk.count || 0} archives · ${Number(bk.total_size_mb || 0).toFixed(1)} MB</span>
            </div>
            <div style="font-size:12px;color:#94a3b8;font-family:ui-monospace,monospace">
              Dir: ${this._esc(bk.backup_dir || '—')}<br>
              ${bk.cron_line ? `Cron: ${this._esc(bk.cron_line)}` : ''}
            </div>
          </div>

          <div style="display:flex;flex-direction:column;gap:6px;max-height:42vh;overflow:auto">
            ${files.length === 0 ? `<div class="hub-empty">No backup archives found in directory.</div>` : files.map((f) => `
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 11px;border-radius:10px;background:rgba(2,6,23,0.48);border:1px solid rgba(148,163,184,0.16);font-size:12px">
                <span style="font-family:ui-monospace,monospace;color:#e2e8f0;word-break:break-all">${this._esc(f.name)}</span>
                <span style="white-space:nowrap;color:#94a3b8;font-weight:700">${Number(f.size_mb || 0).toFixed(2)} MB · ${this._esc(fmtAgeHours(f.age_hours))}</span>
              </div>
            `).join('')}
          </div>

          <div class="hub-form-actions">
            ${bk.backup_script ? `<button class="hub-btn primary" data-run-bk="1">📦 Run Backup Now</button>` : ''}
            <button class="hub-btn ghost" data-close-bk="1">Close</button>
          </div>
        </div>
      `;
      portal.bodyEl.onclick = (e) => {
        if (e.target && e.target.closest && e.target.closest('[data-close-bk]')) {
          window.HubModal.closePortal('games-backups');
          return;
        }
        if (e.target && e.target.closest && e.target.closest('[data-run-bk]')) {
          window.HubModal.closePortal('games-backups');
          void this._triggerGameAction(g, 'backup');
        }
      };
      portal.open();
    }

    // Opens the live async job output modal; subsequent updates are driven by fast polling.
    async _openJobModal(jobId) {
      if (!window.HubModal || !window.HubModal.getPortal) return;
      this._openJobId = jobId;
      const portal = window.HubModal.getPortal('games-job', {
        title: `⚙️ Job Output · ${jobId}`,
        maxWidth: '800px',
      });
      portal.bodyEl.onclick = (e) => {
        if (e.target && e.target.closest && e.target.closest('[data-close-job]')) {
          this._openJobId = '';
          window.HubModal.closePortal('games-job');
        }
      };
      portal.bodyEl.innerHTML = `<div class="hub-empty"><span class="hub-spinner"></span> Loading job output…</div>`;
      portal.open();
      await this._refreshOpenJob(jobId);
    }

    // Refreshes the open job modal while preserving manual scroll position unless pinned near bottom.
    async _refreshOpenJob(jobId) {
      const portal = window.HubModal && window.HubModal.getPortal
        ? window.HubModal.getPortal('games-job')
        : null;
      if (!portal || !portal.isOpen) {
        this._openJobId = '';
        return;
      }
      try {
        const res = await this._apiGet({ cmd: 'job', job_id: jobId });
        const j = res.job || {};
        const st = j.status || 'unknown';
        const act = String(j.action || '').toLowerCase();
        const isProv = act === 'provision';
        const pillCls = st === 'completed' ? 'ok' : st === 'failed' ? 'err' : 'sky';
        const prevBodyScroll = portal.bodyEl.scrollTop || 0;
        const prevPre = portal.bodyEl.querySelector('pre');
        // Stick to tail only if the user was already within 36px of the bottom before re-render.
        const wasNearBottom = !prevPre
          || (prevPre.scrollHeight - prevPre.scrollTop - prevPre.clientHeight) < 36;
        const prevPreScroll = prevPre ? prevPre.scrollTop : 0;
        const cleanLog = String(j.log_tail || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
        const gameLabel = j.game_name || j.game_id || 'Game Server';
        let statusBanner = '';
        if (st === 'completed') {
          statusBanner = `
            <div class="hub-desc-box" style="border-color:rgba(52,211,153,0.50);background:rgba(16,185,129,0.14);color:#d1fae5">
              <strong>✅ ${isProv ? 'Install complete' : `${this._esc((act || 'Job').toUpperCase())} complete`} — good to close!</strong>
              ${isProv ? `<div style="margin-top:3px;font-size:12px;color:#a7f3d0">${this._esc(gameLabel)} is installed and ready on the dashboard. Click <strong>Start</strong> on its card whenever you want to launch it.</div>` : ''}
            </div>
          `;
        } else if (st === 'queued' || st === 'running') {
          statusBanner = `
            <div class="hub-desc-box" style="border-color:rgba(56,189,248,0.40);background:rgba(14,165,233,0.12);color:#e0f2fe;display:flex;align-items:center;gap:9px">
              <span class="hub-spinner" style="width:14px;height:14px;flex-shrink:0"></span>
              <span>${isProv ? `Installing ${this._esc(gameLabel)} on the game host…` : `Running ${this._esc(act || 'job')}…`} Runs in the background — safe to watch live or close this window.</span>
            </div>
          `;
        }
        portal.bodyEl.innerHTML = `
          <div style="display:flex;flex-direction:column;gap:10px">
            <div class="hub-meta-row">
              <span class="hub-pill ${pillCls}">${this._esc(st.toUpperCase())}</span>
              <span class="hub-pill purple">${this._esc((j.action || '').toUpperCase())}</span>
              <span>${this._esc(gameLabel)}</span>
              ${j.duration_sec !== null && j.duration_sec !== undefined ? `<span style="color:#94a3b8">${j.duration_sec}s</span>` : ''}
              ${j.exit_code !== null && j.exit_code !== undefined ? `<span style="color:#94a3b8">Exit ${j.exit_code}</span>` : ''}
            </div>
            ${statusBanner}
            ${j.error ? `<div class="hub-form-err">${this._esc(j.error)}</div>` : ''}
            <pre class="hub-desc-box" style="max-height:52vh;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:1.45;margin:0">${this._esc(cleanLog || '(Waiting for output…)')}</pre>
            <div class="hub-form-actions">
              <button class="hub-btn ${st === 'completed' ? 'ok' : 'ghost'}" data-close-job="1">
                ${st === 'completed' ? '✓ Done · Good to Close' : 'Close'}
              </button>
            </div>
          </div>
        `;
        if (prevBodyScroll > 0) portal.bodyEl.scrollTop = prevBodyScroll;
        const pre = portal.bodyEl.querySelector('pre');
        if (pre) {
          pre.scrollTop = wasNearBottom ? pre.scrollHeight : prevPreScroll;
        }
        if (st === 'completed' || st === 'failed') {
          this._openJobId = '';
          void this._fetchStatus(false);
        }
      } catch (err) {
        portal.bodyEl.innerHTML = `<div class="hub-form-err">${this._esc(err.message || String(err))}</div>`;
      }
    }
  }

  // === Custom Element Registration ===

  if (window.HubCore && window.HubCore.defineOrUpgrade) {
    window.HubCore.defineOrUpgrade('unified-games-hub', UnifiedGamesHub, GAMES_HUB_VER);
  } else if (!customElements.get('unified-games-hub')) {
    customElements.define('unified-games-hub', UnifiedGamesHub);
  }
  if (window.HubCore && window.HubCore.registerCard) {
    window.HubCore.registerCard({
      type: 'unified-games-hub',
      name: 'Unified Game Servers Hub',
      description: 'Multi-game dedicated server control & backup health dashboard',
    });
  }
})();
