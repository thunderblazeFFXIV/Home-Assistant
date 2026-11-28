/**
 * Unified Network & Infrastructure Console (v27)
 * Custom Lovelace Panel Card: custom:unified-network-hub
 * Polls `/api/home_hub/status?action=network_hub` + live HA router sensors and embeds `<hub-guest-wifi>`.
 * Responsive 4-tab layout for iPhone, Tablet, and Desktop:
 *   1. Overview  — Multi-node health strip, KPI tiles, quick Pi-hole pause/temp-allow, 24h DNS chart
 *   2. Network   — ASUS GT-BE98 Pro (4-core CPU, RAM, 5 temps), AiMesh, Tailscale VPN gateway, Netgear 26-port faceplate, LAN clients
 *   3. Pi-hole   — Dual Pi-hole v6 command center, load split, Top Blocked/Clients, Live Blocked Feed + Temp 1m / Allow / Block
 *   4. Proxmox   — Proxmox VE host CPU/RAM/Disk, Storage pools, and detailed VM/LXC resource cards
 */
class UnifiedNetworkHub extends (window.HubCardBase || HTMLElement) {
  // === Constructor & Lifecycle ===

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._hass = null;
    this._config = {};
    this._networkHubVersion = 27;
    this._initialized = false;
    this._activeTab = 'overview'; // 'overview' | 'network' | 'pihole' | 'proxmox'
    this._data = null;
    this._loading = true;
    this._error = '';
    this._busyAction = '';
    this._authModalOpen = false;
    this._authSaving = false;
    this._authFeedback = '';
    this._activeDetailTab = {};
    this._feedFilter = '';
    this._clientFilter = '';
    this._lanOnlineOpen = true;
    this._lanOfflineOpen = false;
    this._allowedRecently = new Set();
    this._pollTimer = null;
    this._tempTickTimer = null;
    this._lastHassSig = '';
    this._boundVisRefresh = () => {
      if (!document.hidden) void this._fetchNetworkStatus(false);
    };
  }

  setConfig(config) {
    this._config = config || {};
  }

  // Starts 15s backend telemetry polling (paused when hidden or editing credentials) and 1s temp-allow countdown ticks.
  connectedCallback() {
    if (!this._initialized) {
      this._renderSkeleton();
      this._initialized = true;
    }
    void this._fetchNetworkStatus(true);
    if (window.HubGuestWifi) void window.HubGuestWifi.fetch('status');
    if (!this._pollTimer) {
      this._pollTimer = setInterval(() => {
        if (!document.hidden && !this._authModalOpen) {
          void this._fetchNetworkStatus(false);
        }
      }, 15000);
    }
    if (!this._tempTickTimer) {
      this._tempTickTimer = setInterval(() => {
        if (!document.hidden && this._data && Array.isArray(this._data.temp_allows) && this._data.temp_allows.length > 0) {
          this._updateTempCountdownsOnly();
        }
      }, 1000);
    }
    document.addEventListener('visibilitychange', this._boundVisRefresh);
  }

  disconnectedCallback() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._tempTickTimer) {
      clearInterval(this._tempTickTimer);
      this._tempTickTimer = null;
    }
    document.removeEventListener('visibilitychange', this._boundVisRefresh);
    this._authModalOpen = false;
    if (window.HubModal) {
      window.HubModal.closePortal('net-auth', true);
    }
  }

  // Watches live HA router throughput/CPU/RAM/thermal sensors and refreshes Overview/Network tabs only on change.
  set hass(hass) {
    this._hass = hass;
    if (!this._initialized) {
      this._renderSkeleton();
      this._initialized = true;
    }
    const routerIds = [
      'sensor.192_168_50_1_download_speed',
      'sensor.192_168_50_1_upload_speed',
      'sensor.192_168_50_1_download',
      'sensor.192_168_50_1_upload',
      'sensor.192_168_50_1_devices_connected',
      'sensor.192_168_50_1_cpu_usage',
      'sensor.192_168_50_1_memory_usage',
      'sensor.192_168_50_1_uptime',
      'sensor.192_168_50_1_cpu_temperature',
      'sensor.192_168_50_1_2_4ghz_temperature',
      'sensor.192_168_50_1_5ghz_temperature',
      'sensor.192_168_50_1_5ghz_temperature_radio_2',
      'sensor.192_168_50_1_6ghz_temperature',
    ];
    const sig = routerIds.map((id) => (hass.states[id] ? hass.states[id].state : '')).join('|');
    if (sig !== this._lastHassSig) {
      this._lastHassSig = sig;
      if (this._activeTab === 'network' || this._activeTab === 'overview') {
        this._updateUI();
      }
    }
  }

  // === Telemetry Formatters & Tab Navigation ===

  // Reads an HA sensor value/unit when valid, falling back to the backend-polled router snapshot.
  _hVal(eid, fallback = null) {
    const st = this._hass && this._hass.states && this._hass.states[eid];
    if (st && st.state !== 'unavailable' && st.state !== 'unknown') {
      return { state: st.state, unit: (st.attributes && st.attributes.unit_of_measurement) || '' };
    }
    if (fallback !== null && fallback !== undefined) {
      return { state: String(fallback), unit: '' };
    }
    return null;
  }

  _fmtNum(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return '0';
    return Math.round(num).toLocaleString();
  }

  _fmtCompact(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return '0';
    if (num >= 1000000) return `${(num / 1000000).toFixed(2)}M`;
    if (num >= 10000) return `${(num / 1000).toFixed(1)}K`;
    return Math.round(num).toLocaleString();
  }

  _fmtTimer(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s <= 0) return '';
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
    return m > 0 ? `${m}m ${String(r).padStart(2, '0')}s` : `${r}s`;
  }

  _fmtUptime(raw) {
    if (raw === null || raw === undefined || raw === '') return '—';
    const num = Number(raw);
    if (!Number.isNaN(num) && num > 0) {
      const d = Math.floor(num / 86400);
      const h = Math.floor((num % 86400) / 3600);
      const m = Math.floor((num % 3600) / 60);
      if (d > 0) return `${d}d ${h}h`;
      if (h > 0) return `${h}h ${m}m`;
      return `${m}m`;
    }
    const dt = new Date(raw);
    if (!Number.isNaN(dt.getTime())) {
      const diffSec = Math.max(0, Math.floor((Date.now() - dt.getTime()) / 1000));
      const d = Math.floor(diffSec / 86400);
      const h = Math.floor((diffSec % 86400) / 3600);
      const m = Math.floor((diffSec % 3600) / 60);
      if (d > 0) return `${d}d ${h}h`;
      if (h > 0) return `${h}h ${m}m`;
      return `${m}m`;
    }
    return String(raw);
  }

  // Normalizes mixed bit/byte throughput sensor units (Mbps, Kbps, MB/s, KB/s, B/s) into Mbps/Kbps strings.
  _fmtSpeed(obj) {
    if (!obj) return '—';
    const v = Number(obj.state);
    if (Number.isNaN(v)) return `${obj.state} ${obj.unit}`.trim();
    const u = (obj.unit || '').toLowerCase();
    if (u.includes('mbit') || u.includes('mbps')) return `${v.toFixed(1)} Mbps`;
    if (u.includes('kbit') || u.includes('kbps')) return v >= 1000 ? `${(v / 1000).toFixed(1)} Mbps` : `${v.toFixed(0)} Kbps`;
    if (u.includes('mb/s') || u.includes('mbyte')) return `${(v * 8).toFixed(1)} Mbps`;
    if (u.includes('kb/s') || u.includes('kbyte')) return `${((v * 8) / 1000).toFixed(1)} Mbps`;
    if (u.includes('b/s')) return v >= 125000 ? `${((v * 8) / 1000000).toFixed(1)} Mbps` : `${((v * 8) / 1000).toFixed(0)} Kbps`;
    return `${v.toFixed(1)} ${obj.unit || 'Mbps'}`.trim();
  }

  _fmtDataVol(obj) {
    if (!obj) return '';
    const v = Number(obj.state);
    if (Number.isNaN(v)) return `${obj.state} ${obj.unit}`.trim();
    return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${obj.unit || 'GB'}`;
  }

  _fmtMb(mb) {
    if (mb === null || mb === undefined || Number.isNaN(Number(mb))) return '—';
    const v = Number(mb);
    return v >= 1024 ? `${(v / 1024).toFixed(1)} GB` : `${Math.round(v)} MB`;
  }

  _fmtGb(gb) {
    if (gb === null || gb === undefined || Number.isNaN(Number(gb))) return '—';
    const v = Number(gb);
    if (v >= 1024) return `${(v / 1024).toFixed(2)} TB`;
    if (v > 0 && v < 1) return `${Math.round(v * 1024)} MB`;
    return `${v >= 100 ? Math.round(v) : Number(v.toFixed(1))} GB`;
  }

  _fmtBytes(bytes) {
    if (bytes === null || bytes === undefined || Number.isNaN(Number(bytes))) return '—';
    const b = Math.max(0, Number(bytes));
    if (b >= 1073741824) return `${(b / 1073741824).toFixed(2)} GB`;
    if (b >= 1048576) return `${(b / 1048576).toFixed(b >= 104857600 ? 0 : 1)} MB`;
    if (b >= 1024) return `${(b / 1024).toFixed(0)} KB`;
    return `${Math.round(b)} B`;
  }

  _fmtRateBps(bps) {
    if (bps === null || bps === undefined || Number.isNaN(Number(bps))) return '—';
    const bits = Math.max(0, Number(bps)) * 8;
    if (bits >= 1000000) return `${(bits / 1000000).toFixed(1)} Mbps`;
    if (bits >= 1000) return `${(bits / 1000).toFixed(bits >= 100000 ? 0 : 1)} Kbps`;
    return `${Math.round(Math.max(0, Number(bps)))} B/s`;
  }

  // Converts router thermal sensor readings to °F/°C and classifies severity (ok / warm / hot).
  _fmtTemp(obj) {
    if (!obj || Number.isNaN(Number(obj.state))) return null;
    const raw = Number(obj.state);
    const u = (obj.unit || '').toUpperCase();
    const isF = u.includes('F') || raw > 105;
    const c = isF ? (raw - 32) * (5 / 9) : raw;
    const f = isF ? raw : raw * (9 / 5) + 32;
    const level = c >= 82 ? 'hot' : (c >= 68 ? 'warm' : 'ok');
    return { text: `${Math.round(f)}°F`, sub: `${Math.round(c)}°C`, level };
  }

  _fmtClock(unixSec) {
    if (!unixSec) return '';
    const d = new Date(Number(unixSec) * 1000);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  }

  _showToast(msg, autoClearMs = 4500) {
    const text = String(msg || '');
    const tone = /❌|failed|error/i.test(text)
      ? 'error'
      : (/⚠️|warning|blocked/i.test(text)
        ? 'warn'
        : (/✅|enabled|copied|saved/i.test(text) ? 'success' : 'info'));
    super._toast(text, tone, autoClearMs === 0 ? 0 : autoClearMs);
  }

  _setActiveTab(tab) {
    if (!['overview', 'network', 'pihole', 'proxmox'].includes(tab)) return;
    this._activeTab = tab;
    this._updateUI();
  }

  // === Backend Polling, Dual Pi-hole Controls & Auth Setup ===

  // Polls the unified backend network_hub snapshot (infra pings, router, switch SNMP, Pi-holes, Proxmox, Tailscale).
  async _fetchNetworkStatus(showLoading = false) {
    if (showLoading) {
      this._loading = true;
      this._updateUI();
    }
    try {
      const json = await this._apiGet('network_hub', { cmd: 'status' });
      if (json && json.ok) {
        this._data = json;
        this._error = '';
      } else {
        this._error = (json && json.error) || 'Failed to load network status';
      }
    } catch (err) {
      this._error = `Network poll error: ${err && err.message ? err.message : 'unreachable'}`;
      if (this._data) this._showToast(this._error);
    } finally {
      this._loading = false;
      this._updateUI();
    }
  }

  // Pauses or resumes blocking on one or both Pi-hole v6 servers with an optional auto-resume timer.
  async _setPiholeBlocking(target, enable, timerSec = 0) {
    if (this._busyAction) return;
    this._busyAction = `${target}:${enable}:${timerSec}`;
    this._showToast(
      enable
        ? `Resuming blocking on ${target === 'both' ? 'both Pi-holes' : target}...`
        : `Pausing ${target === 'both' ? 'both Pi-holes' : target} for ${Math.round(timerSec / 60)}m...`,
      0
    );
    try {
      const resp = await this._apiGet('network_hub', {
        cmd: 'blocking',
        target,
        blocking: enable ? '1' : '0',
        timer: String(enable ? 0 : timerSec),
      }, { raw: true });
      const json = await resp.json();
      if (json && json.ok) {
        this._showToast(
          enable
            ? `Blocking enabled on ${target === 'both' ? 'both Pi-holes' : target}.`
            : `Paused ${target === 'both' ? 'both Pi-holes' : target} for ${Math.round(timerSec / 60)} min.`
        );
      } else {
        const errs = (json && Array.isArray(json.results))
          ? json.results.filter((r) => !r.ok).map((r) => `${r.id}: ${r.error || 'failed'}`).join('; ')
          : 'Action failed';
        this._showToast(`Warning: ${errs}`);
      }
      await this._fetchNetworkStatus(false);
    } catch (err) {
      this._showToast(`Error: ${err && err.message ? err.message : 'failed'}`);
    } finally {
      this._busyAction = '';
      this._updateUI();
    }
  }

  // Sanitizes a domain and applies permanent allow/block, timed temp-allow (auto-reblock), or revoke across both Pi-holes.
  async _applyDomainRule(op, domain, ttlSec = 0) {
    const clean = String(domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
    if (!clean || !clean.includes('.')) {
      this._showToast('Enter a valid domain (e.g. tracking.example.com)');
      return;
    }
    if (this._busyAction) return;
    this._busyAction = `dom:${op}:${clean}:${ttlSec}`;
    const isTemp = op === 'allow' && ttlSec > 0;
    const isRevoke = op === 'remove_allow';
    this._showToast(
      isRevoke
        ? `Revoking allow for ${clean} on both Pi-holes...`
        : (isTemp
          ? `Temporarily allowing ${clean} for ${ttlSec}s on both Pi-holes...`
          : `${op === 'deny' ? 'Blocking' : 'Allowing'} ${clean} on both Pi-holes...`),
      0
    );
    try {
      const resp = await this._apiGet('network_hub', {
        cmd: 'domain',
        op,
        domain: clean,
        ttl: String(ttlSec || 0),
      }, { raw: true });
      const json = await resp.json();
      if (json && json.ok) {
        if (op === 'allow' && ttlSec === 0) this._allowedRecently.add(clean);
        if (isRevoke) this._allowedRecently.delete(clean);
        this._showToast(
          isRevoke
            ? `Revoked allow for ${clean} on both Pi-holes.`
            : (isTemp
              ? `⏱️ Allowed ${clean} for ${ttlSec}s on both Pi-holes (auto-reblocks automatically).`
              : `${op === 'deny' ? '🚫 Blocked' : '✅ Allowed'} ${clean} on both pihole1 & pihole2.`)
        );
        if (!isRevoke) {
          ['manualDomainInput', 'ovQuickDomainInput'].forEach((id) => {
            const inp = this.shadowRoot && this.shadowRoot.getElementById(id);
            if (inp) inp.value = '';
          });
        }
        await this._fetchNetworkStatus(false);
      } else {
        const errs = (json && Array.isArray(json.results))
          ? json.results.filter((r) => !r.ok).map((r) => `${r.id}: ${r.error || 'failed'}`).join('; ')
          : (json && json.error) || 'Failed';
        this._showToast(`Warning: ${errs}`);
      }
    } catch (err) {
      this._showToast(`Error: ${err && err.message ? err.message : 'failed'}`);
    } finally {
      this._busyAction = '';
      this._updateUI();
    }
  }

  async _toggleAlerts(nextEnabled) {
    try {
      const resp = await this._apiGet('network_hub', {
        cmd: 'alerts',
        enabled: nextEnabled ? '1' : '0',
      }, { raw: true });
      const json = await resp.json();
      if (json && json.ok) {
        if (this._data && this._data.alerts) this._data.alerts.enabled = json.alerts_enabled;
        this._showToast(json.alerts_enabled ? '🔔 Outage & gravity drift push alerts enabled.' : '🔕 Network push alerts muted.');
        this._updateUI();
      }
    } catch (err) {
      this._showToast(`Alert toggle failed: ${err && err.message ? err.message : 'error'}`);
    }
  }

  async _sendTestAlert() {
    this._showToast('Sending test push notification to iPhone...', 0);
    try {
      const resp = await this._apiGet('network_hub', { cmd: 'alerts', test: '1' }, { raw: true });
      const json = await resp.json();
      const alertTarget = (this._data && this._data.alerts && this._data.alerts.target) || 'your device';
      this._showToast(json && json.ok ? `✅ Test alert sent to ${alertTarget}.` : `Alert failed: ${(json && json.error) || 'error'}`);
    } catch (err) {
      this._showToast(`Test alert failed: ${err && err.message ? err.message : 'error'}`);
    }
  }

  // Base64-encodes setup credentials in X-Network-Config header to save write-only secrets into HA secrets.yaml and test links.
  async _savePiholeAuth(formEl) {
    if (this._authSaving) return;
    this._authSaving = true;
    this._authFeedback = 'Saving to HA .storage & testing connections...';
    this._renderAuthModal();
    try {
      const payload = {
        piholes: [
          {
            id: 'pihole1',
            name: (formEl.querySelector('#ph1Name')?.value || 'pihole1').trim(),
            url: (formEl.querySelector('#ph1Url')?.value || '').trim(),
            password: formEl.querySelector('#ph1Pass')?.value || '',
          },
          {
            id: 'pihole2',
            name: (formEl.querySelector('#ph2Name')?.value || 'pihole2').trim(),
            url: (formEl.querySelector('#ph2Url')?.value || '').trim(),
            password: formEl.querySelector('#ph2Pass')?.value || '',
          },
        ],
        switch_snmp: {
          community: (formEl.querySelector('#swCommunity')?.value || '').trim(),
        },
        proxmox: {
          url: (formEl.querySelector('#pveUrl')?.value || '').trim(),
          token_id: (formEl.querySelector('#pveTokId')?.value || '').trim(),
          token_secret: (formEl.querySelector('#pveTokSec')?.value || '').trim(),
        },
        tailscale: {
          telemetry_url: (formEl.querySelector('#tsTelemetryUrl')?.value || '').trim(),
        },
      };
      const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
      const resp = await fetch(this._apiUrl('network_hub', { cmd: 'save_auth' }), {
        method: 'GET',
        headers: { 'X-Network-Config': b64 },
        cache: 'no-store',
      });
      const json = await resp.json();
      if (!resp.ok || !json.ok) {
        throw new Error((json && json.error) || `HTTP ${resp.status}`);
      }
      const results = Array.isArray(json.piholes) ? json.piholes : [];
      const lines = results.map((r) =>
        r.authenticated
          ? `✅ ${r.name}: Connected`
          : `⚠️ ${r.name}: ${r.error || 'Auth failed'}`
      );
      if (json.proxmox && json.proxmox.configured) {
        lines.push(json.proxmox.online ? `✅ Proxmox: ${json.proxmox.node}` : `⚠️ Proxmox: ${json.proxmox.error || 'Unreachable'}`);
      }
      if (json.tailscale && json.tailscale.telemetry_url) {
        lines.push(json.tailscale.telemetry_online ? `✅ Tailscale Telemetry: ${json.tailscale.peers_online}/${json.tailscale.peers_total} peers` : `⚠️ Tailscale Telemetry: ${json.tailscale.telemetry_error || 'Unreachable'}`);
      }
      this._authFeedback = lines.join(' · ');
      await this._fetchNetworkStatus(false);
    } catch (err) {
      this._authFeedback = `❌ Save failed: ${err && err.message ? err.message : 'error'}`;
    } finally {
      this._authSaving = false;
      this._renderAuthModal();
    }
  }

  _openAuthModal() {
    this._authModalOpen = true;
    this._authFeedback = '';
    this._renderAuthModal();
  }

  _closeAuthModal() {
    this._authModalOpen = false;
    this._authFeedback = '';
    this._renderAuthModal();
  }

  // === Temp-Allow Countdowns & SVG Telemetry Charts ===

  // Maps active temp-allowed domains to remaining seconds for live 1Hz UI countdowns.
  _getActiveTempAllowsMap() {
    const out = new Map();
    const list = (this._data && Array.isArray(this._data.temp_allows)) ? this._data.temp_allows : [];
    const nowSec = Date.now() / 1000;
    for (const item of list) {
      const rem = item.expires_at ? Math.ceil(Number(item.expires_at) - nowSec) : Number(item.remaining_sec || 0);
      if (rem > 0 && item.domain) {
        out.set(String(item.domain).toLowerCase(), rem);
      }
    }
    return out;
  }

  // Ticks temp-allow chips and Live Feed button timers in-place each second without re-rendering the tab.
  _updateTempCountdownsOnly() {
    const activeMap = this._getActiveTempAllowsMap();
    const bars = this.shadowRoot.querySelectorAll('[data-temp-bar]');
    bars.forEach((bar) => this._populateTempBar(bar, activeMap));
    if (this._activeTab === 'pihole') {
      this.shadowRoot.querySelectorAll('[data-temp-allow-dom]').forEach((btn) => {
        const d = String(btn.getAttribute('data-temp-allow-dom') || '').toLowerCase();
        const rem = activeMap.get(d) || 0;
        btn.textContent = rem > 0 ? `⏱️ ${rem}s` : '⏱️ 1m';
      });
    }
  }

  _populateTempBar(bar, activeMap) {
    if (!bar) return;
    if (activeMap.size === 0) {
      bar.style.display = 'none';
      bar.innerHTML = '';
      return;
    }
    bar.style.display = 'flex';
    bar.innerHTML = Array.from(activeMap.entries()).map(([dom, rem]) => `
      <span class="temp-allow-chip">
        <span>⏱️ ${this._esc(dom)} · ${rem}s</span>
        <button class="temp-allow-x" data-revoke-temp="${this._esc(dom)}" title="Re-block now">✖</button>
      </span>
    `).join('');
    bar.querySelectorAll('[data-revoke-temp]').forEach((b) => {
      b.addEventListener('click', () => this._applyDomainRule('remove_allow', b.getAttribute('data-revoke-temp'), 0));
    });
  }

  // Renders a 1-hour RX/TX area/polyline SVG chart from Proxmox RRD Tailscale gateway telemetry.
  _buildTailscaleHistorySvg(points) {
    if (!Array.isArray(points) || points.length < 2) {
      return `<div style="font-size:12px;color:#64748b;padding:10px 0;">Waiting for 1-hour Proxmox RRD traffic history...</div>`;
    }
    const w = 640;
    const h = 104;
    const padY = 8;
    const maxVal = Math.max(1250, ...points.map((p) => Math.max(Number(p.rx_bps || 0), Number(p.tx_bps || 0))));
    const stepX = w / (points.length - 1);
    const ptsRx = points.map((p, i) => `${(i * stepX).toFixed(1)},${(h - padY - (Number(p.rx_bps || 0) / maxVal) * (h - padY * 2)).toFixed(1)}`);
    const ptsTx = points.map((p, i) => `${(i * stepX).toFixed(1)},${(h - padY - (Number(p.tx_bps || 0) / maxVal) * (h - padY * 2)).toFixed(1)}`);
    const areaRx = `M0,${h} L${ptsRx.join(' L')} L${w},${h} Z`;
    const areaTx = `M0,${h} L${ptsTx.join(' L')} L${w},${h} Z`;
    return `
      <svg class="chart-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
        <defs>
          <linearGradient id="tsGradRx" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#10b981" stop-opacity="0.45"/>
            <stop offset="100%" stop-color="#10b981" stop-opacity="0.02"/>
          </linearGradient>
          <linearGradient id="tsGradTx" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#a855f7" stop-opacity="0.42"/>
            <stop offset="100%" stop-color="#a855f7" stop-opacity="0.03"/>
          </linearGradient>
        </defs>
        <line x1="0" y1="${(h / 2).toFixed(1)}" x2="${w}" y2="${(h / 2).toFixed(1)}" stroke="rgba(148,163,184,0.14)" stroke-dasharray="4 4"/>
        <path d="${areaRx}" fill="url(#tsGradRx)"/>
        <polyline points="${ptsRx.join(' ')}" fill="none" stroke="#10b981" stroke-width="2"/>
        <path d="${areaTx}" fill="url(#tsGradTx)"/>
        <polyline points="${ptsTx.join(' ')}" fill="none" stroke="#a855f7" stroke-width="1.8"/>
      </svg>
      <div class="chart-axis">
        <span>60m ago</span>
        <span>30m ago</span>
        <span>Peak: ${this._esc(this._fmtRateBps(maxVal))} · Now</span>
      </div>
    `;
  }

  // Renders a 24-hour combined total vs. blocked DNS traffic area/polyline SVG chart across both Pi-holes.
  _buildHistorySvg(buckets) {
    if (!Array.isArray(buckets) || buckets.length < 2) {
      return `<div style="font-size:12px;color:#64748b;padding:12px 0;">Waiting for 24h Pi-hole history...</div>`;
    }
    const w = 640;
    const h = 112;
    const padY = 8;
    const maxVal = Math.max(10, ...buckets.map((b) => Number(b.total || 0)));
    const stepX = w / (buckets.length - 1);
    const ptsTotal = buckets.map((b, i) => `${(i * stepX).toFixed(1)},${(h - padY - (Number(b.total || 0) / maxVal) * (h - padY * 2)).toFixed(1)}`);
    const ptsBlocked = buckets.map((b, i) => `${(i * stepX).toFixed(1)},${(h - padY - (Number(b.blocked || 0) / maxVal) * (h - padY * 2)).toFixed(1)}`);
    const areaTotal = `M0,${h} L${ptsTotal.join(' L')} L${w},${h} Z`;
    const areaBlocked = `M0,${h} L${ptsBlocked.join(' L')} L${w},${h} Z`;
    return `
      <svg class="chart-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
        <defs>
          <linearGradient id="nhGradTotal" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.45"/>
            <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.02"/>
          </linearGradient>
          <linearGradient id="nhGradBlk" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#f87171" stop-opacity="0.52"/>
            <stop offset="100%" stop-color="#f87171" stop-opacity="0.04"/>
          </linearGradient>
        </defs>
        <line x1="0" y1="${(h / 2).toFixed(1)}" x2="${w}" y2="${(h / 2).toFixed(1)}" stroke="rgba(148,163,184,0.14)" stroke-dasharray="4 4"/>
        <path d="${areaTotal}" fill="url(#nhGradTotal)"/>
        <polyline points="${ptsTotal.join(' ')}" fill="none" stroke="#38bdf8" stroke-width="2"/>
        <path d="${areaBlocked}" fill="url(#nhGradBlk)"/>
        <polyline points="${ptsBlocked.join(' ')}" fill="none" stroke="#f87171" stroke-width="1.8"/>
      </svg>
      <div class="chart-axis">
        <span>24h ago</span>
        <span>12h ago</span>
        <span>Peak: ${this._fmtNum(maxVal)} / 10m · Now</span>
      </div>
    `;
  }

  // === Shadow DOM Skeleton, Auth Modal CSS & Router Telemetry ===

  _renderSkeleton() {
    this.shadowRoot.innerHTML = `
      <style>
        ${window.HubUI ? window.HubUI.BASE_CSS : ''}
        :host { min-height: 100vh; overflow-x: clip; }
        .net-shell {
          width: 100%;
          max-width: 1240px;
          margin: 0 auto;
          padding: 14px 12px 48px;
          overflow-x: clip;
        }
        @media (min-width: 760px) {
          .net-shell { padding: 18px 20px 54px; }
        }
        #tabContent { width: 100%; max-width: 100%; min-width: 0; }
        .net-topbar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 10px;
          margin-bottom: 12px;
        }
        .net-title-wrap {
          display: flex;
          align-items: center;
          gap: 10px;
          flex-wrap: wrap;
        }
        .net-title {
          margin: 0;
          font-size: 21px;
          font-weight: 800;
          letter-spacing: -0.02em;
        }
        .net-pill {
          font-size: 11px;
          font-weight: 700;
          padding: 3px 9px;
          border-radius: 999px;
          background: rgba(16, 185, 129, 0.16);
          border: 1px solid rgba(16, 185, 129, 0.42);
          color: #6ee7b7;
          white-space: nowrap;
        }
        .net-pill.warn {
          background: rgba(245, 158, 11, 0.16);
          border-color: rgba(245, 158, 11, 0.45);
          color: #fcd34d;
        }
        .net-pill.err {
          background: rgba(239, 68, 68, 0.16);
          border-color: rgba(239, 68, 68, 0.45);
          color: #fca5a5;
        }
        .net-actions {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 6px;
        }
        .nav-tabs {
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 6px;
          background: rgba(15, 23, 42, 0.78);
          border: 1px solid rgba(148, 163, 184, 0.22);
          border-radius: 15px;
          padding: 5px;
          margin-bottom: 14px;
          backdrop-filter: blur(10px);
          -webkit-backdrop-filter: blur(10px);
        }
        .nav-tab {
          appearance: none;
          border: 1px solid transparent;
          background: transparent;
          color: #94a3b8;
          border-radius: 11px;
          padding: 9px 6px;
          font-size: 13px;
          font-weight: 800;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
          white-space: nowrap;
        }
        @media (max-width: 480px) {
          .nav-tab {
            font-size: 11.5px;
            padding: 8px 4px;
            gap: 4px;
          }
        }
        .nav-tab.active {
          background: linear-gradient(135deg, rgba(2, 132, 199, 0.85), rgba(79, 70, 229, 0.85));
          border-color: rgba(56, 189, 248, 0.55);
          color: #ffffff;
          box-shadow: 0 4px 14px rgba(14, 165, 233, 0.25);
        }
        .btn {
          appearance: none;
          border: 1px solid rgba(148, 163, 184, 0.25);
          background: rgba(30, 41, 59, 0.78);
          color: #f8fafc;
          border-radius: 10px;
          padding: 7px 11px;
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 5px;
          transition: transform 0.1s ease, background 0.15s ease, border-color 0.15s ease;
          text-decoration: none;
          white-space: nowrap;
        }
        .btn:active { transform: scale(0.97); }
        .btn:disabled { opacity: 0.52; cursor: wait; }
        .btn-primary {
          background: linear-gradient(135deg, #0284c7, #4f46e5);
          border-color: rgba(56, 189, 248, 0.5);
        }
        .btn-warn {
          background: rgba(245, 158, 11, 0.16);
          border-color: rgba(245, 158, 11, 0.45);
          color: #fde68a;
        }
        .btn-ok {
          background: rgba(16, 185, 129, 0.16);
          border-color: rgba(16, 185, 129, 0.45);
          color: #a7f3d0;
        }
        .btn-danger {
          background: rgba(239, 68, 68, 0.16);
          border-color: rgba(239, 68, 68, 0.45);
          color: #fecaca;
        }
        .btn-sm { padding: 5px 9px; font-size: 11.5px; border-radius: 8px; }
        .sec-lbl {
          font-size: 11px;
          font-weight: 800;
          letter-spacing: 0.08em;
          text-transform: uppercase;
          color: #94a3b8;
          margin: 16px 2px 9px;
        }
        .sec-lbl:first-child { margin-top: 2px; }
        .glass-card {
          background: rgba(15, 23, 42, 0.78);
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 18px;
          padding: 15px 16px;
          min-width: 0;
          max-width: 100%;
          overflow: hidden;
          backdrop-filter: blur(10px);
          -webkit-backdrop-filter: blur(10px);
        }
        .grid-4 {
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 10px;
          min-width: 0;
        }
        @media (max-width: 900px) { .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; } }
        .grid-3 {
          display: grid;
          grid-template-columns: repeat(3, minmax(0, 1fr));
          gap: 10px;
          min-width: 0;
        }
        @media (max-width: 820px) { .grid-3 { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; } }
        .grid-2 {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 12px;
          min-width: 0;
        }
        @media (max-width: 820px) { .grid-2 { grid-template-columns: minmax(0, 1fr); } }
        .node-chip {
          appearance: none;
          width: 100%;
          min-width: 0;
          max-width: 100%;
          overflow: hidden;
          text-align: left;
          background: rgba(15, 23, 42, 0.76);
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 14px;
          padding: 11px 13px;
          color: #f8fafc;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          transition: border-color 0.15s ease, transform 0.1s ease;
        }
        .node-chip:active { transform: scale(0.98); }
        .node-chip:hover { border-color: rgba(56, 189, 248, 0.5); }
        .node-left { min-width: 0; flex: 1; }
        .node-name {
          font-size: 13px;
          font-weight: 800;
          display: flex;
          align-items: center;
          gap: 7px;
          line-height: 1.25;
          white-space: normal;
        }
        .node-name > span:last-child {
          white-space: normal;
          overflow-wrap: anywhere;
          min-width: 0;
        }
        .node-sub {
          font-size: 11px;
          color: #94a3b8;
          margin-top: 2px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          flex-shrink: 0;
          background: #64748b;
        }
        .dot.on { background: #10b981; box-shadow: 0 0 8px rgba(16, 185, 129, 0.75); }
        .dot.off { background: #ef4444; box-shadow: 0 0 8px rgba(239, 68, 68, 0.75); }
        .latency-badge {
          font-size: 10.5px;
          font-weight: 800;
          padding: 3px 7px;
          border-radius: 999px;
          background: rgba(30, 41, 59, 0.9);
          border: 1px solid rgba(148, 163, 184, 0.22);
          color: #cbd5e1;
          white-space: nowrap;
        }
        .kpi-card {
          background: rgba(15, 23, 42, 0.78);
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 16px;
          padding: 13px 14px;
          min-width: 0;
          max-width: 100%;
          overflow: hidden;
          cursor: pointer;
          transition: border-color 0.15s ease;
        }
        .kpi-card:hover { border-color: rgba(56, 189, 248, 0.45); }
        .stat-box {
          background: rgba(30, 41, 59, 0.55);
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 13px;
          padding: 11px 13px;
          min-width: 0;
          max-width: 100%;
          overflow: hidden;
        }
        .stat-lbl {
          font-size: 10.5px;
          font-weight: 700;
          color: #94a3b8;
          text-transform: uppercase;
          letter-spacing: 0.04em;
        }
        .stat-val { font-size: 18px; font-weight: 800; color: #ffffff; margin-top: 4px; line-height: 1.2; overflow-wrap: anywhere; }
        .stat-sub { font-size: 11px; color: #94a3b8; margin-top: 3px; overflow-wrap: anywhere; }
        .bar-track {
          margin-top: 7px;
          height: 6px;
          width: 100%;
          border-radius: 999px;
          background: rgba(148, 163, 184, 0.2);
          overflow: hidden;
        }
        .bar-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #38bdf8, #818cf8); }
        .temp-strip {
          display: flex;
          flex-wrap: wrap;
          gap: 7px;
          margin-top: 12px;
          padding-top: 11px;
          border-top: 1px solid rgba(148, 163, 184, 0.14);
        }
        .temp-chip {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          background: rgba(30, 41, 59, 0.62);
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 999px;
          padding: 4px 10px;
          font-size: 11.5px;
          font-weight: 700;
          color: #e2e8f0;
        }
        .temp-chip.warm { border-color: rgba(245, 158, 11, 0.5); color: #fde68a; }
        .temp-chip.hot { border-color: rgba(239, 68, 68, 0.6); color: #fca5a5; }
        .cores-row {
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 8px;
          margin-top: 10px;
        }
        @media (max-width: 500px) { .cores-row { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
        .core-mini {
          background: rgba(30, 41, 59, 0.45);
          border: 1px solid rgba(148, 163, 184, 0.14);
          border-radius: 10px;
          padding: 7px 9px;
          font-size: 11px;
          color: #cbd5e1;
          font-weight: 700;
        }
        /* Switch 26-port faceplate */
        .port-faceplate {
          margin-top: 12px;
          padding: 12px;
          border-radius: 14px;
          background: rgba(7, 11, 22, 0.72);
          border: 1px solid rgba(148, 163, 184, 0.22);
        }
        .port-grid {
          display: grid;
          grid-template-columns: repeat(13, minmax(0, 1fr));
          gap: 5px;
        }
        @media (max-width: 640px) {
          .port-grid { grid-template-columns: repeat(7, minmax(0, 1fr)); }
        }
        .port-cell {
          border-radius: 7px;
          padding: 6px 2px;
          text-align: center;
          font-size: 10.5px;
          font-weight: 800;
          background: rgba(30, 41, 59, 0.55);
          border: 1px solid rgba(148, 163, 184, 0.16);
          color: #64748b;
        }
        .port-cell.up {
          background: rgba(16, 185, 129, 0.2);
          border-color: rgba(16, 185, 129, 0.65);
          color: #6ee7b7;
          box-shadow: 0 0 8px rgba(16, 185, 129, 0.22);
        }
        .port-cell.sfp {
          border-style: dashed;
        }
        .split-wrap {
          margin-top: 12px;
          padding-top: 11px;
          border-top: 1px solid rgba(148, 163, 184, 0.14);
        }
        .split-hdr {
          display: flex;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 6px;
          font-size: 11.5px;
          color: #cbd5e1;
          font-weight: 700;
          margin-bottom: 6px;
        }
        .split-bar {
          display: flex;
          height: 8px;
          width: 100%;
          border-radius: 999px;
          overflow: hidden;
          background: rgba(148, 163, 184, 0.18);
        }
        .split-seg-1 { background: linear-gradient(90deg, #0ea5e9, #38bdf8); }
        .split-seg-2 { background: linear-gradient(90deg, #8b5cf6, #a78bfa); }
        .chart-wrap {
          margin-top: 12px;
          padding-top: 11px;
          border-top: 1px solid rgba(148, 163, 184, 0.14);
        }
        .chart-hdr {
          display: flex;
          justify-content: space-between;
          align-items: center;
          flex-wrap: wrap;
          gap: 8px;
          margin-bottom: 8px;
          font-size: 11.5px;
          color: #94a3b8;
          font-weight: 700;
        }
        .chart-legend { display: flex; align-items: center; gap: 12px; }
        .leg-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 4px; }
        .chart-svg { width: 100%; height: 112px; display: block; }
        .chart-axis { display: flex; justify-content: space-between; font-size: 10.5px; color: #64748b; margin-top: 4px; }
        .ph-combined {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 12px;
        }
        .ph-summary-kpis { display: flex; align-items: center; flex-wrap: wrap; gap: 16px; }
        .kpi-item { display: flex; flex-direction: column; }
        .kpi-num { font-size: 18px; font-weight: 800; color: #ffffff; }
        .kpi-lbl { font-size: 11px; color: #94a3b8; font-weight: 600; }
        .sync-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
        .ph-head {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 8px;
          margin-bottom: 12px;
          min-width: 0;
        }
        .ph-head > div { min-width: 0; }
        .ph-name { font-size: 15.5px; font-weight: 800; display: flex; align-items: center; gap: 8px; min-width: 0; }
        .ph-url { font-size: 11.5px; color: #94a3b8; margin-top: 2px; overflow-wrap: anywhere; }
        .ph-metrics { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; margin-bottom: 11px; min-width: 0; }
        .ph-mini-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 11px; }
        .detail-tabs { display: flex; gap: 6px; margin-bottom: 8px; }
        .detail-tab {
          appearance: none;
          border: 1px solid rgba(148, 163, 184, 0.22);
          background: rgba(30, 41, 59, 0.5);
          color: #94a3b8;
          border-radius: 8px;
          padding: 5px 10px;
          font-size: 11.5px;
          font-weight: 700;
          cursor: pointer;
        }
        .detail-tab.active {
          background: rgba(56, 189, 248, 0.18);
          border-color: rgba(56, 189, 248, 0.45);
          color: #e0f2fe;
        }
        .rank-list { display: flex; flex-direction: column; gap: 5px; min-width: 0; max-width: 100%; }
        .rank-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          font-size: 12px;
          background: rgba(30, 41, 59, 0.45);
          border-radius: 8px;
          padding: 6px 9px;
          min-width: 0;
          max-width: 100%;
          overflow: hidden;
        }
        .rank-name { flex: 1; color: #e2e8f0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
        .rank-cnt { color: #94a3b8; font-weight: 700; font-variant-numeric: tabular-nums; flex-shrink: 0; }
        .feed-toolbar { display: flex; flex-wrap: wrap; gap: 7px; margin-bottom: 9px; min-width: 0; }
        .feed-toolbar .inp { min-width: 0 !important; }
        .feed-list { display: flex; flex-direction: column; gap: 6px; max-height: 390px; overflow-y: auto; min-width: 0; }
        .feed-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          background: rgba(30, 41, 59, 0.48);
          border: 1px solid rgba(148, 163, 184, 0.14);
          border-radius: 10px;
          padding: 8px 10px;
          min-width: 0;
          max-width: 100%;
        }
        .feed-main { min-width: 0; flex: 1; }
        .feed-domain {
          font-size: 12.5px;
          font-weight: 700;
          color: #f8fafc;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .feed-meta { font-size: 11px; color: #94a3b8; margin-top: 2px; overflow-wrap: anywhere; }
        .feed-actions { display: flex; align-items: center; gap: 5px; flex-shrink: 0; }
        @media (max-width: 560px) {
          .glass-card { padding: 13px 12px; border-radius: 16px; }
          .kpi-card { padding: 10px 11px; border-radius: 14px; }
          .node-chip {
            flex-direction: column;
            align-items: stretch;
            justify-content: space-between;
            gap: 6px;
            padding: 10px 11px;
            border-radius: 14px;
          }
          .node-name { font-size: 12.5px; }
          .node-sub { font-size: 10.5px; }
          .node-chip .latency-badge {
            align-self: flex-start;
            font-size: 11px;
            padding: 2px 8px;
          }
          .ph-summary-kpis {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 10px;
            width: 100%;
          }
          .kpi-num { font-size: 16px; }
          .sync-controls { width: 100%; }
          .sync-controls .btn { flex: 1 1 auto; justify-content: center; }
          .ph-metrics { gap: 7px; }
          .stat-box { padding: 9px 10px; }
          .stat-val { font-size: 15.5px; }
          .ov-quick-temp { width: 100%; min-width: 0 !important; max-width: 100% !important; }
          .feed-toolbar .inp { flex: 1 1 100% !important; width: 100%; }
          .feed-toolbar .btn { flex: 1 1 auto; justify-content: center; }
          .feed-row { flex-direction: column; align-items: stretch; gap: 7px; }
          .feed-actions { width: 100%; }
          .feed-actions .btn { flex: 1 1 0; justify-content: center; }
          .split-hdr { font-size: 10.5px; }
          .field-row { grid-template-columns: minmax(0, 1fr); }
        }
        .temp-allows-bar { display: flex; flex-wrap: wrap; gap: 7px; margin-bottom: 10px; }
        .temp-allow-chip {
          display: inline-flex;
          align-items: center;
          gap: 7px;
          background: rgba(245, 158, 11, 0.16);
          border: 1px solid rgba(245, 158, 11, 0.48);
          color: #fde68a;
          border-radius: 999px;
          padding: 4px 10px;
          font-size: 11.5px;
          font-weight: 700;
        }
        .temp-allow-x {
          appearance: none;
          border: none;
          background: transparent;
          color: #fde68a;
          font-size: 12px;
          cursor: pointer;
          padding: 0 2px;
        }
        .guest-card {
          background: rgba(30, 41, 59, 0.55);
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 14px;
          padding: 12px 13px;
          min-width: 0;
          max-width: 100%;
          overflow: hidden;
        }
        .guest-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 8px;
          margin-bottom: 8px;
        }
        .guest-title {
          font-size: 13.5px;
          font-weight: 800;
          display: flex;
          align-items: center;
          gap: 7px;
          min-width: 0;
        }
        .guest-meta-grid {
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          gap: 6px;
          font-size: 11px;
          color: #cbd5e1;
        }
        @media (max-width: 560px) {
          .guest-meta-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 8px;
          }
        }
        .guest-bars {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 10px;
          margin-top: 8px;
        }
        .guest-bars.single {
          grid-template-columns: minmax(0, 1fr);
        }
        @media (max-width: 480px) {
          .guest-bars {
            grid-template-columns: minmax(0, 1fr);
            gap: 6px;
          }
        }
        .guest-bar-hdr {
          display: flex;
          justify-content: space-between;
          align-items: center;
          font-size: 10px;
          font-weight: 700;
          color: #94a3b8;
          margin-bottom: 3px;
        }
        .guest-bar-item .bar-track {
          margin-top: 0;
          height: 4px;
        }
        .guest-net-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 6px 12px;
          margin-top: 8px;
          padding: 6px 9px;
          border-radius: 9px;
          background: rgba(15, 23, 42, 0.52);
          border: 1px solid rgba(148, 163, 184, 0.14);
          font-size: 11px;
          color: #cbd5e1;
        }
        .guest-net-live {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          font-weight: 700;
        }
        .guest-net-tot {
          color: #94a3b8;
          font-size: 10.5px;
          font-weight: 600;
        }
        .ts-badge-row {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 6px;
        }
        .ts-peers-wrap {
          margin-top: 12px;
          padding-top: 10px;
          border-top: 1px solid rgba(148, 163, 184, 0.14);
        }
        .ts-peers-hdr {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 6px;
          margin-bottom: 8px;
          font-size: 11.5px;
          font-weight: 700;
          color: #cbd5e1;
        }
        .ts-peers-list {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 7px;
          max-height: 290px;
          overflow-y: auto;
          min-width: 0;
        }
        @media (max-width: 720px) { .ts-peers-list { grid-template-columns: minmax(0, 1fr); } }
        .ts-peer-row {
          background: rgba(15, 23, 42, 0.55);
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 11px;
          padding: 9px 10px;
          display: flex;
          flex-direction: column;
          gap: 5px;
          min-width: 0;
        }
        .ts-peer-row.active {
          border-color: rgba(16, 185, 129, 0.42);
          background: rgba(16, 185, 129, 0.08);
        }
        .ts-peer-row.offline {
          opacity: 0.72;
        }
        .ts-peer-top {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          min-width: 0;
        }
        .ts-peer-name {
          display: flex;
          align-items: center;
          gap: 7px;
          font-size: 12.5px;
          font-weight: 700;
          color: #f8fafc;
          min-width: 0;
          line-height: 1.25;
          white-space: normal;
          overflow-wrap: anywhere;
        }
        .ts-peer-sub {
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 4px 10px;
          font-size: 11px;
          color: #94a3b8;
          padding-left: 15px;
        }
        .ts-conn-pill {
          font-size: 10px;
          font-weight: 700;
          padding: 2px 7px;
          border-radius: 999px;
          white-space: nowrap;
          flex-shrink: 0;
        }
        .ts-conn-pill.direct {
          background: rgba(16, 185, 129, 0.18);
          border: 1px solid rgba(16, 185, 129, 0.4);
          color: #6ee7b7;
        }
        .ts-conn-pill.relay {
          background: rgba(245, 158, 11, 0.16);
          border: 1px solid rgba(245, 158, 11, 0.4);
          color: #fcd34d;
        }
        .ts-conn-pill.idle {
          background: rgba(148, 163, 184, 0.14);
          border: 1px solid rgba(148, 163, 184, 0.25);
          color: #94a3b8;
        }
        .ts-setup-banner {
          margin-top: 12px;
          padding: 10px 12px;
          border-radius: 12px;
          background: rgba(56, 189, 248, 0.08);
          border: 1px dashed rgba(56, 189, 248, 0.36);
          display: flex;
          align-items: center;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 10px;
          font-size: 11.5px;
          color: #cbd5e1;
        }
        .pve-attach-strip {
          display: flex;
          flex-wrap: wrap;
          gap: 5px;
          margin-top: 9px;
          padding-top: 8px;
          border-top: 1px solid rgba(148, 163, 184, 0.14);
          min-width: 0;
        }
        .pve-attach-chip {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          background: rgba(15, 23, 42, 0.65);
          border: 1px solid rgba(148, 163, 184, 0.22);
          border-radius: 999px;
          padding: 3px 8px;
          font-size: 10.5px;
          font-weight: 700;
          color: #e2e8f0;
          max-width: 100%;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .pve-attach-chip.muted {
          color: #94a3b8;
          border-color: rgba(148, 163, 184, 0.14);
          background: rgba(15, 23, 42, 0.35);
        }
        .pve-attach-chip .dot { width: 6px; height: 6px; }
        .clients-grid {
          display: grid;
          grid-template-columns: repeat(auto-fill, minmax(min(100%, 270px), 1fr));
          gap: 7px;
          max-height: 360px;
          overflow-y: auto;
          min-width: 0;
        }
        @media (max-width: 900px) { .clients-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
        @media (max-width: 520px) { .clients-grid { grid-template-columns: minmax(0, 1fr); } }
        .client-row {
          background: rgba(30, 41, 59, 0.45);
          border: 1px solid rgba(148, 163, 184, 0.14);
          border-radius: 10px;
          padding: 8px 10px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          font-size: 12px;
          min-width: 0;
          max-width: 100%;
          overflow: hidden;
        }
        .client-row.offline {
          background: rgba(15, 23, 42, 0.48);
          border-color: rgba(148, 163, 184, 0.14);
          flex-direction: column;
          align-items: stretch;
          gap: 5px;
          padding: 9px 10px;
          opacity: 0.92;
        }
        .client-off-top {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          min-width: 0;
        }
        .client-off-meta {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          font-size: 11px;
          color: #94a3b8;
          padding-left: 14px;
          min-width: 0;
        }
        .client-vendor {
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          min-width: 0;
          color: #cbd5e1;
        }
        .client-seen {
          flex: 0 0 auto;
          white-space: nowrap;
          color: #64748b;
          font-weight: 600;
        }
        .client-forget-btn {
          background: transparent;
          border: 1px solid rgba(148, 163, 184, 0.2);
          color: #94a3b8;
          border-radius: 6px;
          width: 20px;
          height: 20px;
          padding: 0;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          font-size: 10px;
          cursor: pointer;
          flex: 0 0 auto;
          transition: all 0.15s ease;
        }
        .client-forget-btn:hover {
          background: rgba(239, 68, 68, 0.18);
          border-color: rgba(239, 68, 68, 0.45);
          color: #fca5a5;
        }
        .client-name-wrap {
          display: flex;
          align-items: center;
          gap: 7px;
          min-width: 0;
          flex: 1;
        }
        .client-name-wrap .dot {
          width: 7px;
          height: 7px;
          flex: 0 0 auto;
        }
        .lan-exp-stack {
          display: flex;
          flex-direction: column;
          gap: 10px;
          min-width: 0;
        }
        .lan-expander {
          border: 1px solid rgba(148, 163, 184, 0.16);
          border-radius: 12px;
          background: rgba(15, 23, 42, 0.36);
          overflow: hidden;
          min-width: 0;
        }
        .lan-exp-hdr {
          width: 100%;
          background: rgba(30, 41, 59, 0.5);
          border: none;
          color: #f1f5f9;
          padding: 10px 12px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          cursor: pointer;
          font: inherit;
          font-size: 12.5px;
          font-weight: 700;
          text-align: left;
          transition: background 0.15s ease;
        }
        .lan-exp-hdr:hover {
          background: rgba(51, 65, 85, 0.62);
        }
        .lan-exp-title {
          display: flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
        }
        .lan-exp-badge {
          font-size: 11px;
          font-weight: 700;
          padding: 2px 8px;
          border-radius: 999px;
          background: rgba(16, 185, 129, 0.16);
          color: #6ee7b7;
          border: 1px solid rgba(16, 185, 129, 0.3);
        }
        .lan-exp-badge.offline {
          background: rgba(148, 163, 184, 0.14);
          color: #94a3b8;
          border-color: rgba(148, 163, 184, 0.24);
        }
        .lan-exp-chev {
          font-size: 12px;
          color: #94a3b8;
          transition: transform 0.18s ease;
        }
        .lan-expander.open .lan-exp-chev {
          transform: rotate(180deg);
        }
        .lan-exp-body {
          display: none;
          padding: 10px;
          border-top: 1px solid rgba(148, 163, 184, 0.12);
        }
        .lan-expander.open .lan-exp-body {
          display: block;
        }
        .auth-prompt {
          background: rgba(245, 158, 11, 0.1);
          border: 1px dashed rgba(245, 158, 11, 0.45);
          border-radius: 13px;
          padding: 14px;
          text-align: center;
        }
        .auth-prompt p { margin: 0 0 10px; font-size: 12.5px; color: #fde68a; line-height: 1.4; }
        .ph-ver-line {
          font-size: 11px;
          color: #64748b;
          margin-top: 8px;
          display: flex;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 6px;
        }
      </style>

      <div class="net-shell">
        <div class="net-topbar">
          <div class="net-title-wrap">
            <h2 class="net-title">🌐 Network</h2>
            <span class="net-pill" id="overallHealthPill">Checking...</span>
          </div>
          <div class="net-actions">
            <button class="btn" id="alertsToggleBtn">🔔 Alerts</button>
            <button class="btn" id="openAuthBtn">🔑 Setup</button>
            <button class="btn btn-primary" id="refreshNetBtn">🔄 Refresh</button>
          </div>
        </div>

        <div class="nav-tabs" id="navTabs">
          <button class="nav-tab active" data-tab="overview"><span>🏠</span><span>Overview</span></button>
          <button class="nav-tab" data-tab="network"><span>📡</span><span>Network</span></button>
          <button class="nav-tab" data-tab="pihole"><span>🛡️</span><span>Pi-hole</span></button>
          <button class="nav-tab" data-tab="proxmox"><span>🖥️</span><span>Proxmox</span></button>
        </div>

        <div id="tabContent"></div>
      </div>
    `;

    this.shadowRoot.getElementById('refreshNetBtn').addEventListener('click', () => this._fetchNetworkStatus(true));
    this.shadowRoot.getElementById('openAuthBtn').addEventListener('click', () => this._openAuthModal());
    this.shadowRoot.getElementById('alertsToggleBtn').addEventListener('click', () => {
      const cur = !(this._data && this._data.alerts && this._data.alerts.enabled === false);
      void this._toggleAlerts(!cur);
    });
    this.shadowRoot.querySelectorAll('#navTabs .nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => this._setActiveTab(btn.getAttribute('data-tab')));
    });
  }

  // Scoped stylesheet injected into the <hub-modal> credentials/setup portal.
  _getAuthModalCss() {
    return `
      .modal-hint { font-size: 12px; color: #94a3b8; line-height: 1.45; margin-bottom: 4px; }
      .field-group {
        background: rgba(30, 41, 59, 0.55);
        border: 1px solid rgba(148, 163, 184, 0.2);
        border-radius: 14px;
        padding: 12px;
        margin-bottom: 10px;
      }
      .field-group-title {
        font-size: 12.5px;
        font-weight: 800;
        margin-bottom: 8px;
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      .field-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-bottom: 8px; }
      .inp {
        background: rgba(15, 23, 42, 0.9);
        border: 1px solid rgba(148, 163, 184, 0.3);
        border-radius: 10px;
        padding: 8px 10px;
        color: #f8fafc;
        font-size: 12.5px;
        outline: none;
        width: 100%;
      }
      .inp:focus { border-color: #38bdf8; }
      .net-pill {
        font-size: 11px;
        font-weight: 700;
        padding: 3px 9px;
        border-radius: 999px;
        background: rgba(16, 185, 129, 0.16);
        border: 1px solid rgba(16, 185, 129, 0.42);
        color: #6ee7b7;
        white-space: nowrap;
      }
      .net-pill.warn {
        background: rgba(245, 158, 11, 0.16);
        border-color: rgba(245, 158, 11, 0.45);
        color: #fcd34d;
      }
      .btn {
        appearance: none;
        border: 1px solid rgba(148, 163, 184, 0.25);
        background: rgba(30, 41, 59, 0.78);
        color: #f8fafc;
        border-radius: 10px;
        padding: 7px 11px;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        white-space: nowrap;
      }
      .btn:active { transform: scale(0.97); }
      .btn:disabled { opacity: 0.52; cursor: wait; }
      .btn-sm { padding: 5px 9px; font-size: 11.5px; border-radius: 8px; }
      .btn-primary {
        background: linear-gradient(135deg, #0284c7, #4f46e5);
        border-color: rgba(56, 189, 248, 0.5);
      }
      .modal-feedback { font-size: 12px; color: #cbd5e1; margin-bottom: 10px; line-height: 1.4; }
      .modal-foot { display: flex; justify-content: flex-end; gap: 8px; }
    `;
  }

  // Merges live HA router sensors with backend snapshot fallbacks (speeds, 4-core CPU, RAM, and 5 thermal zones).
  _getRouterLive() {
    const br = (this._data && this._data.router) || {};
    const dlSpd = this._hVal('sensor.192_168_50_1_download_speed', br.download_speed);
    const ulSpd = this._hVal('sensor.192_168_50_1_upload_speed', br.upload_speed);
    const dlTot = this._hVal('sensor.192_168_50_1_download', br.download_total);
    const ulTot = this._hVal('sensor.192_168_50_1_upload', br.upload_total);
    const devs = (br.live_connected_count !== undefined && br.live_connected_count !== null)
      ? { state: String(br.live_connected_count), unit: '' }
      : this._hVal('sensor.192_168_50_1_devices_connected', br.devices_connected);
    const cpu = this._hVal('sensor.192_168_50_1_cpu_usage', br.cpu_usage);
    const mem = this._hVal('sensor.192_168_50_1_memory_usage', br.memory_usage);
    const memUsed = this._hVal('sensor.192_168_50_1_memory_used', br.memory_used);
    const memFree = this._hVal('sensor.192_168_50_1_memory_free', br.memory_free);
    const up = this._hVal('sensor.192_168_50_1_uptime', br.uptime);
    const cores = [0, 1, 2, 3].map((idx) => {
      const cVal = this._hVal(`sensor.192_168_50_1_cpu_core_${idx + 1}_usage`, br.cpu_cores && br.cpu_cores[idx]);
      return cVal && !Number.isNaN(Number(cVal.state)) ? Math.round(Number(cVal.state)) : null;
    });
    const temps = [
      { label: 'CPU', val: this._fmtTemp(this._hVal('sensor.192_168_50_1_cpu_temperature', br.cpu_temp)) },
      { label: '2.4 GHz', val: this._fmtTemp(this._hVal('sensor.192_168_50_1_2_4ghz_temperature', br.temp_2g)) },
      { label: '5 GHz-1', val: this._fmtTemp(this._hVal('sensor.192_168_50_1_5ghz_temperature', br.temp_5g)) },
      { label: '5 GHz-2', val: this._fmtTemp(this._hVal('sensor.192_168_50_1_5ghz_temperature_radio_2', br.temp_5g2)) },
      { label: '6 GHz', val: this._fmtTemp(this._hVal('sensor.192_168_50_1_6ghz_temperature', br.temp_6g)) },
    ].filter((t) => t.val !== null);

    return {
      dlSpd, ulSpd, dlTot, ulTot, devs, memUsed, memFree, up, cores, temps,
      cpuPct: cpu && !Number.isNaN(Number(cpu.state)) ? Math.max(0, Math.min(100, Math.round(Number(cpu.state)))) : null,
      memPct: mem && !Number.isNaN(Number(mem.state)) ? Math.max(0, Math.min(100, Math.round(Number(mem.state)))) : null,
    };
  }

  // === Tab HTML Builders (Overview, Network, Pi-hole, Proxmox) ===

  // Builds the Overview tab: node health chips, 4 KPI cards, quick Pi-hole pause/temp-allow bar, load split, and 24h chart.
  _buildOverviewTabHtml() {
    const infra = (this._data && this._data.infra) || [];
    const piholes = (this._data && this._data.piholes) || [];
    const comb = (this._data && this._data.combined) || {};
    const sw = (this._data && this._data.switch_snmp) || {};
    const pve = (this._data && this._data.proxmox) || {};
    const hist24 = (this._data && this._data.history_24h) || [];
    const rt = this._getRouterLive();

    const nodes = [
      ...infra.map((i) => ({
        name: i.name,
        sub: `${i.role} · ${i.host}`,
        online: i.online,
        badge: i.online ? `${i.latency_ms} ms` : 'OFFLINE',
        tab: 'network',
      })),
      ...piholes.map((p) => ({
        name: p.name,
        sub: `Pi-hole v6 · ${p.host}`,
        online: p.online,
        badge: !p.online ? 'OFFLINE' : (p.blocking === 'disabled' ? 'PAUSED' : `${p.latency_ms} ms`),
        tab: 'pihole',
      })),
    ];
    if (pve.configured) {
      nodes.push({
        name: `Proxmox · ${pve.node || 'pve'}`,
        sub: pve.online ? `${(pve.guests || []).filter((g) => g.status === 'running').length}/${(pve.guests || []).length} running` : 'Hypervisor',
        online: pve.online,
        badge: pve.online ? `CPU ${pve.cpu_pct ?? '—'}%` : 'OFFLINE',
        tab: 'proxmox',
      });
    }
    const ts = (this._data && this._data.tailscale) || {};
    const tsGuest = ts.guest || null;
    if (ts.detected) {
      const tsUp = Boolean((tsGuest && tsGuest.status === 'running' && tsGuest.tunnel_up) || ts.telemetry_online);
      const tsIp = (ts.self && ts.self.tailscale_ip) || (tsGuest && tsGuest.tailscale_ip) || '';
      const tsBadge = !tsUp
        ? 'OFFLINE'
        : (ts.telemetry_online
          ? `${ts.peers_online}/${ts.peers_total} peers`
          : (tsGuest && tsGuest.rx_bps !== null && tsGuest.rx_bps !== undefined
            ? `↓ ${this._fmtRateBps(tsGuest.rx_bps)}`
            : 'VPN UP'));
      nodes.push({
        name: 'Tailscale VPN',
        sub: tsIp ? `${tsIp}${tsGuest && tsGuest.lan_ip ? ` · ${tsGuest.lan_ip}` : ''}` : 'Proxmox LXC Gateway',
        online: tsUp,
        badge: tsBadge,
        tab: 'network',
      });
    }

    const split = Array.isArray(comb.split) ? comb.split : [];
    const s1 = split[0] || { name: 'pihole1', pct: 50, queries: 0 };
    const s2 = split[1] || { name: 'pihole2', pct: 50, queries: 0 };
    const anyAuth = Boolean(comb.any_authenticated);
    const pveRunning = (pve.guests || []).filter((g) => g.status === 'running').length;

    return `
      <div class="sec-lbl">System Health</div>
      <div class="grid-3">
        ${nodes.map((n) => `
          <button class="node-chip" data-jump-tab="${n.tab}">
            <div class="node-left">
              <div class="node-name"><span class="dot ${n.online ? 'on' : 'off'}"></span><span>${this._esc(n.name)}</span></div>
              <div class="node-sub">${this._esc(n.sub)}</div>
            </div>
            <span class="latency-badge">${this._esc(n.badge)}</span>
          </button>
        `).join('')}
      </div>

      <div class="sec-lbl">Live Summary</div>
      <div class="grid-4">
        <div class="kpi-card" data-jump-tab="network">
          <div class="stat-lbl">Router &amp; Clients</div>
          <div class="stat-val">${rt.devs ? `${this._esc(rt.devs.state)} clients` : '—'}</div>
          <div class="stat-sub">↓ ${this._esc(this._fmtSpeed(rt.dlSpd))} · ↑ ${this._esc(this._fmtSpeed(rt.ulSpd))}</div>
        </div>
        <div class="kpi-card" data-jump-tab="pihole">
          <div class="stat-lbl">DNS Blocked (24h)</div>
          <div class="stat-val" style="color:#38bdf8;">${anyAuth ? `${comb.percent_blocked}%` : '—'}</div>
          <div class="stat-sub">${anyAuth ? `${this._fmtCompact(comb.total_blocked)} / ${this._fmtCompact(comb.total_queries)} · ${comb.gravity_synced ? 'Synced ✓' : 'Diff'}` : 'Configure Auth'}</div>
        </div>
        <div class="kpi-card" data-jump-tab="network">
          <div class="stat-lbl">Netgear Switch</div>
          <div class="stat-val">${sw.reachable && sw.poe_watts !== null ? `${sw.poe_watts} W` : 'Online'}</div>
          <div class="stat-sub">${sw.reachable ? `${sw.active_ports}/${sw.total_ports} ports · ${sw.poe_budget_watts || 190}W max` : (sw.host ? this._esc(sw.host) : 'Switch Offline')}</div>
        </div>
        <div class="kpi-card" data-jump-tab="proxmox">
          <div class="stat-lbl">Proxmox Host</div>
          <div class="stat-val">${pve.online ? `${pve.cpu_pct ?? '—'}% CPU` : (pve.configured ? 'Offline' : 'Not Set')}</div>
          <div class="stat-sub">${pve.online ? `RAM ${pve.ram_pct ?? '—'}% · ${pveRunning}/${(pve.guests || []).length} active` : 'Tap to configure'}</div>
        </div>
      </div>

      <div class="sec-lbl">Quick DNS Controls</div>
      <div class="glass-card">
        <div class="ph-combined">
          <div class="sync-controls">
            ${anyAuth ? `
              <button class="btn btn-sm btn-warn" data-blk-target="both" data-blk-enable="0" data-blk-timer="300" ${this._busyAction ? 'disabled' : ''}>⏸️ Pause Both 5m</button>
              <button class="btn btn-sm btn-warn" data-blk-target="both" data-blk-enable="0" data-blk-timer="900" ${this._busyAction ? 'disabled' : ''}>⏸️ 15m</button>
              <button class="btn btn-sm btn-warn" data-blk-target="both" data-blk-enable="0" data-blk-timer="1800" ${this._busyAction ? 'disabled' : ''}>⏸️ 30m</button>
              <button class="btn btn-sm btn-ok" data-blk-target="both" data-blk-enable="1" data-blk-timer="0" ${this._busyAction ? 'disabled' : ''}>▶️ Resume Both</button>
            ` : `<button class="btn btn-primary btn-sm" data-open-auth="1">🔑 Configure Pi-hole App Passwords</button>`}
          </div>
          ${anyAuth ? `
            <div class="ov-quick-temp" style="display:flex;gap:6px;flex:1;min-width:220px;max-width:440px;">
              <input class="inp" id="ovQuickDomainInput" type="text" placeholder="Quick temp-allow domain (1m)..." style="flex:1;min-width:0;" />
              <button class="btn btn-warn btn-sm" id="ovQuickTempBtn">⏱️ 1m</button>
            </div>
          ` : ''}
        </div>
        <div data-temp-bar="1" class="temp-allows-bar" style="display:none;margin-top:10px;margin-bottom:0;"></div>
        ${anyAuth ? `
          <div class="split-wrap">
            <div class="split-hdr">
              <span>${this._esc(s1.name)}: ${s1.pct}% (${this._fmtCompact(s1.queries)})</span>
              <span>DNS Load Split</span>
              <span>${this._esc(s2.name)}: ${s2.pct}% (${this._fmtCompact(s2.queries)})</span>
            </div>
            <div class="split-bar">
              <div class="split-seg-1" style="width:${Math.max(0, Math.min(100, s1.pct))}%;"></div>
              <div class="split-seg-2" style="width:${Math.max(0, Math.min(100, s2.pct))}%;"></div>
            </div>
          </div>
          <div class="chart-wrap">
            <div class="chart-hdr">
              <span>24-Hour Combined DNS Traffic</span>
              <div class="chart-legend">
                <span><span class="leg-dot" style="background:#38bdf8;"></span>Total</span>
                <span><span class="leg-dot" style="background:#f87171;"></span>Blocked</span>
              </div>
            </div>
            ${this._buildHistorySvg(hist24)}
          </div>
        ` : ''}
      </div>
    `;
  }

  // Builds the Tailscale VPN LXC gateway card: live throughput, 1h RRD chart, Direct/DERP peer list, and setup banner.
  _buildTailscaleCardHtml() {
    const ts = (this._data && this._data.tailscale) || {};
    const g = ts.guest || null;
    if (!ts.detected && !g) return '';
    const running = Boolean((g && g.status === 'running') || ts.telemetry_online);
    const tunnelUp = Boolean((g && g.tunnel_up) || (ts.telemetry_online && ts.backend_state === 'Running'));
    const lanIp = (g && g.lan_ip) || (ts && ts.lan_ip) || '—';
    const vpnIp = (ts.self && ts.self.tailscale_ip) || (g && g.tailscale_ip) || '—';
    const uptimeStr = g && g.uptime ? this._fmtUptime(g.uptime) : '—';
    const rxRate = g ? g.rx_bps : null;
    const txRate = g ? g.tx_bps : null;
    const rxTot = g ? g.net_in_bytes : ts.total_peer_rx_bytes;
    const txTot = g ? g.net_out_bytes : ts.total_peer_tx_bytes;
    const hist1h = (g && Array.isArray(g.history_1h)) ? g.history_1h : [];
    const peers = Array.isArray(ts.peers) ? ts.peers : [];
    const routes = Array.isArray(ts.subnet_routes) ? ts.subnet_routes : [];

    return `
      <div class="sec-lbl">Tailscale VPN Gateway · ${g ? `LXC ${this._esc(g.vmid)}` : 'Local Telemetry'}</div>
      <div class="glass-card">
        <div class="ph-head">
          <div>
            <div class="ph-name">
              <span class="dot ${tunnelUp ? 'on' : 'off'}"></span>
              <span>Tailscale VPN Gateway</span>
            </div>
            <div class="ph-url">
              ${this._esc(vpnIp)} · LAN ${this._esc(lanIp)} · Uptime: ${this._esc(uptimeStr)}${ts.version ? ` · v${this._esc(ts.version)}` : ''}
            </div>
          </div>
          <div class="ts-badge-row">
            <span class="net-pill ${tunnelUp ? '' : (running ? 'warn' : 'err')}">${tunnelUp ? 'Tunnel Up' : (running ? 'No Tunnel' : 'Stopped')}</span>
            ${ts.is_exit_node ? `<span class="net-pill">Exit Node</span>` : ''}
            ${routes.length > 0 ? `<span class="net-pill">${this._esc(routes.join(', '))}</span>` : ''}
            <span class="net-pill ${ts.telemetry_online ? '' : 'warn'}">${ts.telemetry_online ? 'Telemetry Live' : 'Proxmox Only'}</span>
          </div>
        </div>

        <div class="grid-4">
          <div class="stat-box">
            <div class="stat-lbl">Live VPN Speed</div>
            <div class="stat-val" style="font-size:15.5px;color:#6ee7b7;">↓ ${this._esc(this._fmtRateBps(rxRate))}</div>
            <div class="stat-sub" style="color:#d8b4fe;">↑ ${this._esc(this._fmtRateBps(txRate))}</div>
          </div>
          <div class="stat-box">
            <div class="stat-lbl">Session Traffic</div>
            <div class="stat-val" style="font-size:15.5px;">↓ ${this._esc(this._fmtBytes(rxTot))}</div>
            <div class="stat-sub">↑ ${this._esc(this._fmtBytes(txTot))} since boot</div>
          </div>
          <div class="stat-box">
            <div class="stat-lbl">Tailnet Peers</div>
            <div class="stat-val">${ts.telemetry_online ? `${ts.peers_online} / ${ts.peers_total}` : (tunnelUp ? 'Active' : 'Offline')}</div>
            <div class="stat-sub">
              ${ts.telemetry_online
                ? `${ts.peers_active} active · ${ts.peers_direct} direct · ${ts.peers_relayed} relay`
                : 'Enable local telemetry for peers'}
            </div>
          </div>
          <div class="stat-box">
            <div class="stat-lbl">Tunnel &amp; Routes</div>
            <div class="stat-val" style="font-size:14px;">${this._esc(vpnIp)}</div>
            <div class="stat-sub">${routes.length > 0 ? this._esc(routes.join(', ')) : (ts.tailnet ? this._esc(ts.tailnet) : 'tailscale0 · WireGuard')}</div>
          </div>
        </div>

        <div class="chart-wrap">
          <div class="chart-hdr">
            <span>1-Hour Tailscale Gateway Traffic</span>
            <div class="chart-legend">
              <span><span class="leg-dot" style="background:#10b981;"></span>RX (In)</span>
              <span><span class="leg-dot" style="background:#a855f7;"></span>TX (Out)</span>
            </div>
          </div>
          ${this._buildTailscaleHistorySvg(hist1h)}
        </div>

        ${ts.telemetry_online ? `
          <div class="ts-peers-wrap">
            <div class="ts-peers-hdr">
              <span>Tailnet Peers (${peers.length})</span>
              <span style="font-size:11px;color:#94a3b8;">Peer Traffic: ↓ ${this._esc(this._fmtBytes(ts.total_peer_rx_bytes))} · ↑ ${this._esc(this._fmtBytes(ts.total_peer_tx_bytes))}</span>
            </div>
            ${peers.length > 0 ? `
              <div class="ts-peers-list" id="tsPeersList">
                ${peers.map((p) => {
                  const connCls = p.conn_type === 'Direct' ? 'direct' : (p.conn_type === 'Relay' ? 'relay' : 'idle');
                  const connLbl = p.conn_type === 'Direct'
                    ? '⚡ Direct'
                    : (p.conn_type === 'Relay' ? `☁️ DERP${p.relay ? ` · ${p.relay}` : ''}` : (p.online ? 'Online' : 'Offline'));
                  const hasLive = (p.rx_bps && p.rx_bps > 0) || (p.tx_bps && p.tx_bps > 0);
                  const rateStr = hasLive
                    ? `↓ ${this._fmtRateBps(p.rx_bps)} · ↑ ${this._fmtRateBps(p.tx_bps)}`
                    : `↓ ${this._fmtBytes(p.rx_bytes)} · ↑ ${this._fmtBytes(p.tx_bytes)}`;
                  const totStr = `Total ↓ ${this._fmtBytes(p.rx_bytes)} · ↑ ${this._fmtBytes(p.tx_bytes)}`;
                  const seenStr = p.active
                    ? (p.last_handshake ? `Handshake ${this._fmtLastSeen(p.last_handshake)}` : 'Active now')
                    : (p.online ? 'Online' : (p.last_seen ? `Seen ${this._fmtLastSeen(p.last_seen)}` : 'Idle'));
                  let keyStr = '';
                  let keyWarn = false;
                  if (p.key_expiry) {
                    const daysLeft = Math.floor((Number(p.key_expiry) - Date.now() / 1000) / 86400);
                    if (daysLeft >= 0) {
                      keyStr = `Key ${daysLeft}d`;
                      keyWarn = daysLeft < 14;
                    }
                  }
                  const leftMeta = [p.tailscale_ip || '—', p.os, p.owner].filter(Boolean).join(' · ');
                  const detailBits = [];
                  if (p.cur_addr) detailBits.push(p.cur_addr);
                  else if (p.raw_name && p.raw_name !== p.name) detailBits.push(p.raw_name);
                  if (p.routes && p.routes.length) detailBits.push(`Routes: ${p.routes.join(', ')}`);
                  else if (p.exit_node) detailBits.push('Exit Node');
                  if (hasLive) detailBits.push(totStr);
                  if (keyStr) detailBits.push(keyStr);
                  const leftDetail = detailBits.length ? detailBits.join(' · ') : 'WireGuard peer';
                  return `
                    <div class="ts-peer-row ${p.active ? 'active' : (p.online ? '' : 'offline')}">
                      <div class="ts-peer-top">
                        <div class="ts-peer-name" title="${this._esc(p.name)} (${this._esc(p.dns_name || p.tailscale_ip)})">
                          <span class="dot ${p.online ? 'on' : 'off'}"></span>
                          <span>${this._esc(p.name)}</span>
                        </div>
                        <span class="ts-conn-pill ${connCls}">${this._esc(connLbl)}</span>
                      </div>
                      <div class="ts-peer-sub">
                        <span>${this._esc(leftMeta)}</span>
                        <span style="color:${hasLive ? '#6ee7b7' : '#cbd5e1'};font-weight:600;">${this._esc(rateStr)}</span>
                      </div>
                      <div class="ts-peer-sub" style="font-size:10.5px;">
                        <span style="${keyWarn ? 'color:#fcd34d;' : ''}">${this._esc(leftDetail)}</span>
                        <span>${this._esc(seenStr)}</span>
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            ` : `<div style="font-size:12px;color:#94a3b8;">No other Tailnet peers registered yet.</div>`}
          </div>
        ` : `
          <div class="ts-setup-banner">
            <div style="min-width:0;flex:1;">
              <strong style="color:#e0f2fe;">Per-Peer Telemetry Ready to Connect</strong>
              <div style="margin-top:2px;color:#94a3b8;">
                Waiting for read-only agent at <code>${this._esc(ts.telemetry_url || `http://${lanIp}:9129/status.json`)}</code> for per-peer RX/TX, Direct vs. DERP relay, and active routes.
              </div>
            </div>
            <div style="display:flex;gap:6px;flex-shrink:0;">
              <button type="button" class="btn btn-sm btn-primary" id="copyTsSetupBtn">📋 Copy LXC Install Cmd</button>
              <button type="button" class="btn btn-sm" data-open-auth="1">Edit URL</button>
            </div>
          </div>
        `}
      </div>
    `;
  }

  // Builds the Network tab: ASUS router metrics/temps, AiMesh & WAN status, Tailscale card, 26-port SNMP faceplate, and LAN clients.
  _buildNetworkTabHtml() {
    const infra = (this._data && this._data.infra) || [];
    const sw = (this._data && this._data.switch_snmp) || {};
    const rt = this._getRouterLive();
    const aimesh = infra.find((i) => i.id === 'aimesh_node') || { online: false, latency_ms: null };
    const wan = infra.find((i) => i.id === 'wan_dns') || { online: false, latency_ms: null };
    const poePct = (sw.poe_watts !== null && sw.poe_budget_watts)
      ? Math.min(100, Math.round((sw.poe_watts / sw.poe_budget_watts) * 100))
      : null;
    const ports = Array.isArray(sw.ports) ? sw.ports : [];

    const routerHost = (this._data && this._data.router && this._data.router.host)
      || (window.HubProfile && window.HubProfile.getEnv('main_router_host'))
      || '192.168.1.1';
    const aimeshHost = aimesh.host
      || (window.HubProfile && window.HubProfile.getEnv('aimesh_node_host'))
      || 'Mesh Node';
    const switchHost = sw.host
      || (window.HubProfile && window.HubProfile.getEnv('netgear_switch_host'))
      || 'Managed Switch';

    return `
      <div class="sec-lbl">Primary Router</div>
      <div class="glass-card">
        <div class="ph-head">
          <div>
            <div class="ph-name"><span class="dot on"></span><span>Primary Router</span></div>
            <div class="ph-url">${this._esc(routerHost)} · Uptime ${this._esc(this._fmtUptime(rt.up ? rt.up.state : null))}</div>
          </div>
          <a class="btn btn-sm" href="http://${this._esc(routerHost)}/" target="_blank" rel="noopener">Open Router ↗</a>
        </div>
        <div class="grid-4">
          <div class="stat-box">
            <div class="stat-lbl">Live Speed</div>
            <div class="stat-val" style="font-size:15.5px;">↓ ${this._esc(this._fmtSpeed(rt.dlSpd))}</div>
            <div class="stat-sub">↑ ${this._esc(this._fmtSpeed(rt.ulSpd))}</div>
          </div>
          <div class="stat-box">
            <div class="stat-lbl">Connected Clients</div>
            <div class="stat-val">${rt.devs ? this._esc(rt.devs.state) : '—'}</div>
            <div class="stat-sub">${rt.dlTot ? `↓ ${this._esc(this._fmtDataVol(rt.dlTot))} · ↑ ${this._esc(this._fmtDataVol(rt.ulTot))}` : 'LAN + Wi-Fi'}</div>
          </div>
          <div class="stat-box">
            <div class="stat-lbl">Router CPU</div>
            <div class="stat-val">${rt.cpuPct !== null ? `${rt.cpuPct}%` : '—'}</div>
            ${rt.cpuPct !== null ? `<div class="bar-track"><div class="bar-fill" style="width:${rt.cpuPct}%;background:${rt.cpuPct > 80 ? '#ef4444' : '#38bdf8'};"></div></div>` : ''}
          </div>
          <div class="stat-box">
            <div class="stat-lbl">Router Memory</div>
            <div class="stat-val">${rt.memPct !== null ? `${rt.memPct}%` : '—'}</div>
            ${rt.memPct !== null ? `<div class="bar-track"><div class="bar-fill" style="width:${rt.memPct}%;background:${rt.memPct > 85 ? '#f59e0b' : '#a855f7'};"></div></div>` : ''}
          </div>
        </div>
        ${rt.cores.some((c) => c !== null) ? `
          <div class="cores-row">
            ${rt.cores.map((c, idx) => `
              <div class="core-mini">
                <div style="display:flex;justify-content:space-between;"><span>Core ${idx + 1}</span><span>${c !== null ? `${c}%` : '—'}</span></div>
                <div class="bar-track" style="height:4px;margin-top:5px;"><div class="bar-fill" style="width:${c || 0}%;"></div></div>
              </div>
            `).join('')}
          </div>
        ` : ''}
        ${rt.temps.length > 0 ? `
          <div class="temp-strip">
            ${rt.temps.map((t) => `<span class="temp-chip ${t.val.level}">🌡️ ${t.label}: ${t.val.text} <span style="opacity:0.65;">(${t.val.sub})</span></span>`).join('')}
          </div>
        ` : ''}
      </div>

      <div class="sec-lbl">Mesh Node &amp; WAN Link</div>
      <div class="grid-2">
        <div class="glass-card" style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
          <div>
            <div class="ph-name"><span class="dot ${aimesh.online ? 'on' : 'off'}"></span><span>Mesh Node</span></div>
            <div class="ph-url">${this._esc(aimeshHost)} · ${aimesh.online ? `Online (${aimesh.latency_ms} ms)` : 'Offline'}</div>
          </div>
          ${aimeshHost && aimeshHost !== 'Mesh Node' ? `<a class="btn btn-sm" href="http://${this._esc(aimeshHost)}/" target="_blank" rel="noopener">Open ↗</a>` : ''}
        </div>
        <div class="glass-card" style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
          <div>
            <div class="ph-name"><span class="dot ${wan.online ? 'on' : 'off'}"></span><span>WAN Internet</span></div>
            <div class="ph-url">Cloudflare 1.1.1.1 · ${wan.online ? `Reachable (${wan.latency_ms} ms)` : 'Offline'}</div>
          </div>
          <span class="net-pill ${wan.online ? '' : 'err'}">${wan.online ? 'Healthy' : 'Down'}</span>
        </div>
      </div>

      ${this._buildTailscaleCardHtml()}

      <div class="sec-lbl">Managed Switch</div>
      <div class="glass-card">
        <div class="ph-head">
          <div>
            <div class="ph-name"><span class="dot ${sw.reachable ? 'on' : 'off'}"></span><span>Managed PoE+ Switch</span></div>
            <div class="ph-url">${this._esc(switchHost)} · Uptime: ${this._esc(this._fmtUptime(sw.uptime_sec))}</div>
          </div>
          ${switchHost && switchHost !== 'Managed Switch' ? `<a class="btn btn-sm" href="http://${this._esc(switchHost)}/" target="_blank" rel="noopener">Admin ↗</a>` : ''}
        </div>
        ${sw.reachable ? `
          <div class="grid-3">
            <div class="stat-box">
              <div class="stat-lbl">PoE Power Draw</div>
              <div class="stat-val">${sw.poe_watts !== null ? `${sw.poe_watts} W` : '—'}</div>
              <div class="stat-sub">${sw.poe_budget_watts ? `of ${sw.poe_budget_watts} W budget (${poePct}%)` : 'PoE+'}</div>
              ${poePct !== null ? `<div class="bar-track"><div class="bar-fill" style="width:${poePct}%;background:${poePct > 80 ? '#f59e0b' : '#10b981'};"></div></div>` : ''}
            </div>
            <div class="stat-box">
              <div class="stat-lbl">Active Ports</div>
              <div class="stat-val">${sw.active_ports !== null ? `${sw.active_ports} / ${sw.total_ports}` : '—'}</div>
              <div class="stat-sub">Live SNMP ifOperStatus</div>
            </div>
            <div class="stat-box">
              <div class="stat-lbl">Switch Uptime</div>
              <div class="stat-val">${this._esc(this._fmtUptime(sw.uptime_sec))}</div>
              <div class="stat-sub">SNMPv2c Read-Only</div>
            </div>
          </div>
          ${ports.length > 0 ? `
            <div class="port-faceplate">
              <div style="display:flex;justify-content:space-between;font-size:11px;color:#94a3b8;font-weight:700;margin-bottom:8px;">
                <span>Live Switch Faceplate (Ports 1–24 + SFP 25–26)</span>
                <span><span style="color:#6ee7b7;">■</span> Up &nbsp; <span style="color:#64748b;">■</span> Down</span>
              </div>
              <div class="port-grid">
                ${ports.map((p) => `<div class="port-cell ${p.up ? 'up' : ''} ${p.port >= 25 ? 'sfp' : ''}" title="Port ${p.port}: ${p.up ? 'Link Up' : 'Down'}">${p.port >= 25 ? `S${p.port - 24}` : p.port}</div>`).join('')}
              </div>
            </div>
          ` : ''}
        ` : `
          <div style="font-size:12.5px;color:#94a3b8;line-height:1.45;">
            Waiting for SNMPv2c on <code>${this._esc(switchHost)}</code>. Check your community string under <strong>🔑 Setup</strong>.
          </div>
        `}
      </div>

      <div class="sec-lbl">Known LAN Devices (${((this._data && this._data.lan_clients) || []).length})</div>
      <div class="glass-card">
        <div class="feed-toolbar">
          <input class="inp" id="clientFilterInput" type="text" value="${this._esc(this._clientFilter)}" placeholder="Search name, IP, MAC, or manufacturer..." style="flex:1;min-width:190px;" />
          <button class="btn btn-sm" id="syncLanBtn" ${this._busyAction ? 'disabled' : ''} title="Reload ASUS router integration &amp; refresh Pi-hole device list">↻ Sync Router</button>
        </div>
        <div class="lan-exp-stack">
          <div class="lan-expander ${this._lanOnlineOpen ? 'open' : ''}" id="lanOnlineExp">
            <button type="button" class="lan-exp-hdr" data-lan-toggle="online" aria-expanded="${this._lanOnlineOpen ? 'true' : 'false'}">
              <span class="lan-exp-title">
                <span class="dot on"></span>
                <span>Online Devices</span>
                <span class="lan-exp-badge" id="lanOnlineCount">0</span>
              </span>
              <span class="lan-exp-chev">▾</span>
            </button>
            <div class="lan-exp-body">
              <div class="clients-grid" id="lanOnlineGrid"></div>
            </div>
          </div>
          <div class="lan-expander ${this._lanOfflineOpen ? 'open' : ''}" id="lanOfflineExp">
            <button type="button" class="lan-exp-hdr" data-lan-toggle="offline" aria-expanded="${this._lanOfflineOpen ? 'true' : 'false'}">
              <span class="lan-exp-title">
                <span class="dot off"></span>
                <span>Offline Devices</span>
                <span class="lan-exp-badge offline" id="lanOfflineCount">0</span>
              </span>
              <span class="lan-exp-chev">▾</span>
            </button>
            <div class="lan-exp-body">
              <div class="clients-grid" id="lanOfflineGrid"></div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // Builds the Pi-hole tab: combined dual Pi-hole v6 KPIs, per-server metric/ranking cards, manual rules, and Live Blocked Feed.
  _buildPiholeTabHtml() {
    const piholes = (this._data && this._data.piholes) || [];
    const comb = (this._data && this._data.combined) || {};
    const hist24 = (this._data && this._data.history_24h) || [];
    const anyAuth = Boolean(comb.any_authenticated);
    const split = Array.isArray(comb.split) ? comb.split : [];
    const s1 = split[0] || { name: 'pihole1', pct: 50, queries: 0 };
    const s2 = split[1] || { name: 'pihole2', pct: 50, queries: 0 };

    return `
      <div class="sec-lbl">Combined Dual Pi-hole v6</div>
      <div class="glass-card" style="margin-bottom:12px;">
        <div class="ph-combined">
          <div class="ph-summary-kpis">
            <div class="kpi-item">
              <span class="kpi-num">${anyAuth ? this._fmtNum(comb.total_queries) : '—'}</span>
              <span class="kpi-lbl">Total Queries (24h)</span>
            </div>
            <div class="kpi-item">
              <span class="kpi-num" style="color:#f87171;">${anyAuth ? this._fmtNum(comb.total_blocked) : '—'}</span>
              <span class="kpi-lbl">Ads Blocked</span>
            </div>
            <div class="kpi-item">
              <span class="kpi-num" style="color:#38bdf8;">${anyAuth ? `${comb.percent_blocked}%` : '—'}</span>
              <span class="kpi-lbl">Block Rate</span>
            </div>
            <div class="kpi-item">
              <span class="kpi-num">${anyAuth ? this._fmtNum(comb.domains_being_blocked) : '—'}</span>
              <span class="kpi-lbl">Gravity ${anyAuth ? (comb.gravity_synced ? '· Synced ✓' : '· Diff') : ''}</span>
            </div>
          </div>
          <div class="sync-controls">
            ${anyAuth ? `
              <button class="btn btn-sm btn-warn" data-blk-target="both" data-blk-enable="0" data-blk-timer="300" ${this._busyAction ? 'disabled' : ''}>⏸️ Pause Both 5m</button>
              <button class="btn btn-sm btn-warn" data-blk-target="both" data-blk-enable="0" data-blk-timer="900" ${this._busyAction ? 'disabled' : ''}>⏸️ 15m</button>
              <button class="btn btn-sm btn-warn" data-blk-target="both" data-blk-enable="0" data-blk-timer="1800" ${this._busyAction ? 'disabled' : ''}>⏸️ 30m</button>
              <button class="btn btn-sm btn-ok" data-blk-target="both" data-blk-enable="1" data-blk-timer="0" ${this._busyAction ? 'disabled' : ''}>▶️ Resume Both</button>
            ` : `<button class="btn btn-primary btn-sm" data-open-auth="1">🔑 Configure Pi-hole App Passwords</button>`}
          </div>
        </div>
        ${anyAuth ? `
          <div class="split-wrap">
            <div class="split-hdr">
              <span>${this._esc(s1.name)}: ${s1.pct}% (${this._fmtNum(s1.queries)})</span>
              <span>DNS Load Split</span>
              <span>${this._esc(s2.name)}: ${s2.pct}% (${this._fmtNum(s2.queries)})</span>
            </div>
            <div class="split-bar">
              <div class="split-seg-1" style="width:${Math.max(0, Math.min(100, s1.pct))}%;"></div>
              <div class="split-seg-2" style="width:${Math.max(0, Math.min(100, s2.pct))}%;"></div>
            </div>
          </div>
          <div class="chart-wrap">
            <div class="chart-hdr">
              <span>24-Hour Combined DNS Traffic</span>
              <div class="chart-legend">
                <span><span class="leg-dot" style="background:#38bdf8;"></span>Total</span>
                <span><span class="leg-dot" style="background:#f87171;"></span>Blocked</span>
              </div>
            </div>
            ${this._buildHistorySvg(hist24)}
          </div>
        ` : ''}
      </div>

      <div class="grid-2">
        ${piholes.map((ph) => {
          const sm = ph.summary || {};
          const q = sm.queries || {};
          const c = sm.clients || {};
          const g = sm.gravity || {};
          const isBlk = ph.blocking === 'enabled';
          const timerStr = ph.timer ? this._fmtTimer(ph.timer) : '';
          const blkBadge = !ph.online
            ? `<span class="net-pill err">Offline</span>`
            : (!ph.authenticated
              ? `<span class="net-pill warn">Auth Required</span>`
              : (isBlk
                ? `<span class="net-pill">Blocking ON</span>`
                : `<span class="net-pill warn">Paused${timerStr ? ` · ${timerStr}` : ''}</span>`));
          const activeTab = this._activeDetailTab[ph.id] || 'blocked';
          const rankItems = activeTab === 'clients' ? (ph.top_clients || []) : (ph.top_blocked || []);
          const sys = ph.system || {};
          const ver = ph.versions || {};

          let bodyHtml = '';
          if (!ph.online) {
            bodyHtml = `<div class="auth-prompt"><p>Server unreachable at ${this._esc(ph.url)}</p></div>`;
          } else if (!ph.authenticated) {
            bodyHtml = `<div class="auth-prompt"><p>${this._esc(ph.error || 'App Password required.')}</p><button class="btn btn-primary btn-sm" data-open-auth="1">🔑 Enter App Password</button></div>`;
          } else {
            bodyHtml = `
              <div class="ph-metrics">
                <div class="stat-box">
                  <div class="stat-lbl">Queries (24h)</div>
                  <div class="stat-val">${this._fmtNum(q.total)}</div>
                  <div class="stat-sub">Cached: ${this._fmtNum(q.cached)} · Clients: ${this._fmtNum(c.active)}</div>
                </div>
                <div class="stat-box">
                  <div class="stat-lbl">Blocked</div>
                  <div class="stat-val" style="color:#f87171;">${this._fmtNum(q.blocked)} <span style="font-size:13px;color:#38bdf8;">(${Number(q.percent_blocked || 0).toFixed(1)}%)</span></div>
                  <div class="stat-sub">Gravity: ${this._fmtNum(g.domains_being_blocked)}</div>
                </div>
              </div>
              <div class="ph-mini-actions">
                <button class="btn btn-sm btn-warn" data-blk-target="${this._esc(ph.id)}" data-blk-enable="0" data-blk-timer="300" ${this._busyAction ? 'disabled' : ''}>⏸️ 5m</button>
                <button class="btn btn-sm btn-warn" data-blk-target="${this._esc(ph.id)}" data-blk-enable="0" data-blk-timer="900" ${this._busyAction ? 'disabled' : ''}>⏸️ 15m</button>
                <button class="btn btn-sm btn-ok" data-blk-target="${this._esc(ph.id)}" data-blk-enable="1" data-blk-timer="0" ${this._busyAction ? 'disabled' : ''}>▶️ Resume</button>
                <a class="btn btn-sm" href="${this._esc(ph.url)}/admin" target="_blank" rel="noopener" style="margin-left:auto;">Admin ↗</a>
              </div>
              <div class="detail-tabs">
                <button class="detail-tab ${activeTab === 'blocked' ? 'active' : ''}" data-ph-tab="${this._esc(ph.id)}" data-tab-val="blocked">Top Blocked</button>
                <button class="detail-tab ${activeTab === 'clients' ? 'active' : ''}" data-ph-tab="${this._esc(ph.id)}" data-tab-val="clients">Top Clients</button>
              </div>
              <div class="rank-list">
                ${rankItems.length > 0 ? rankItems.slice(0, 6).map((it) => `
                  <div class="rank-row">
                    <span class="rank-name" ${activeTab === 'clients' ? 'data-privacy-mask="device"' : ''} title="${this._esc(it.domain || it.name || it.ip)}">${this._esc(it.domain || it.name || it.ip)}</span>
                    <span class="rank-cnt">${this._fmtNum(it.count)}</span>
                  </div>
                `).join('') : `<div class="rank-row"><span class="rank-name" style="color:#64748b;">No data yet</span></div>`}
              </div>
              <div class="ph-ver-line">
                <span>Core ${this._esc(ver.core || 'v6')} · FTL ${this._esc(ver.ftl || 'v6')} · Web ${this._esc(ver.web || 'v6')}</span>
                <span>${sys.cpu_pct !== undefined && sys.cpu_pct !== null ? `CPU ${Number(sys.cpu_pct).toFixed(0)}%` : ''}${sys.ram_pct !== undefined && sys.ram_pct !== null ? ` · RAM ${Number(sys.ram_pct).toFixed(0)}%` : ''}${sys.uptime ? ` · Up ${this._fmtUptime(sys.uptime)}` : ''}</span>
              </div>
            `;
          }
          return `
            <div class="glass-card">
              <div class="ph-head">
                <div>
                  <div class="ph-name"><span class="dot ${ph.online ? 'on' : 'off'}"></span><span>${this._esc(ph.name)}</span></div>
                  <div class="ph-url">${this._esc(ph.host)}${ph.online && ph.latency_ms !== null ? ` · ${ph.latency_ms} ms` : ''}</div>
                </div>
                ${blkBadge}
              </div>
              ${bodyHtml}
            </div>
          `;
        }).join('')}
      </div>

      <div class="sec-lbl">Live Blocked Feed &amp; Dual Temp Allow / Block</div>
      <div class="glass-card">
        <div class="feed-toolbar">
          <input class="inp" id="manualDomainInput" type="text" placeholder="Add domain to both Pi-holes (e.g. site.com)" style="flex:1;min-width:190px;" />
          <button class="btn btn-warn btn-sm" id="manualTempAllowBtn">⏱️ Temp 1m</button>
          <button class="btn btn-ok btn-sm" id="manualAllowBtn">✅ Allow Both</button>
          <button class="btn btn-danger btn-sm" id="manualBlockBtn">🚫 Block Both</button>
        </div>
        <div data-temp-bar="1" class="temp-allows-bar" style="display:none;"></div>
        <div class="feed-toolbar">
          <input class="inp" id="feedFilterInput" type="text" value="${this._esc(this._feedFilter)}" placeholder="Filter live blocked feed by device or domain..." style="flex:1;min-width:200px;" />
        </div>
        <div class="feed-list" id="blockedFeedList"></div>
      </div>
    `;
  }

  // Builds the Proxmox tab: host CPU/RAM/Disk KPIs, storage pools with attached VM/backup chips, and per-VM/LXC resource cards.
  _buildProxmoxTabHtml() {
    const pve = (this._data && this._data.proxmox) || {};
    if (!pve.configured) {
      return `
        <div class="glass-card">
          <div class="auth-prompt">
            <p>Proxmox VE is not configured yet. Add your Proxmox URL and read-only API token to monitor host CPU, RAM, storage pools, and VM/LXC status.</p>
            <button class="btn btn-primary btn-sm" data-open-auth="1">🔑 Configure Proxmox VE</button>
          </div>
        </div>
      `;
    }
    const guests = Array.isArray(pve.guests) ? pve.guests : [];
    const storages = Array.isArray(pve.storages) ? pve.storages : [];
    const runCnt = guests.filter((g) => g.status === 'running').length;

    return `
      <div class="sec-lbl">Proxmox VE Host · ${this._esc(pve.node || 'pve')}</div>
      <div class="glass-card">
        <div class="ph-head">
          <div>
            <div class="ph-name"><span class="dot ${pve.online ? 'on' : 'off'}"></span><span>Proxmox VE · ${this._esc(pve.node || 'pve')}</span></div>
            <div class="ph-url">${this._esc(pve.url)} · Uptime: ${this._esc(this._fmtUptime(pve.uptime))}</div>
          </div>
          <div style="display:flex;gap:6px;">
            <a class="btn btn-sm" href="${this._esc(pve.url)}" target="_blank" rel="noopener">Open UI ↗</a>
            <button class="btn btn-sm" data-open-auth="1">Edit</button>
          </div>
        </div>
        ${pve.online ? `
          <div class="grid-4">
            <div class="stat-box">
              <div class="stat-lbl">Host CPU</div>
              <div class="stat-val">${pve.cpu_pct !== null ? `${pve.cpu_pct}%` : '—'}</div>
              <div class="stat-sub">${pve.maxcpu ? `${pve.maxcpu} vCPUs` : 'Node CPU'}</div>
              ${pve.cpu_pct !== null ? `<div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, pve.cpu_pct)}%;"></div></div>` : ''}
            </div>
            <div class="stat-box">
              <div class="stat-lbl">Host Memory</div>
              <div class="stat-val">${pve.ram_pct !== null ? `${pve.ram_pct}%` : '—'}</div>
              <div class="stat-sub">${pve.mem_used_gb !== null ? `${pve.mem_used_gb} / ${pve.mem_total_gb} GB` : 'Node RAM'}</div>
              ${pve.ram_pct !== null ? `<div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, pve.ram_pct)}%;background:#a855f7;"></div></div>` : ''}
            </div>
            <div class="stat-box">
              <div class="stat-lbl">Root Disk</div>
              <div class="stat-val">${pve.disk_pct !== null ? `${pve.disk_pct}%` : '—'}</div>
              <div class="stat-sub">${pve.disk_used_gb !== null ? `${pve.disk_used_gb} / ${pve.disk_total_gb} GB` : 'Node Disk'}</div>
              ${pve.disk_pct !== null ? `<div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, pve.disk_pct)}%;background:#10b981;"></div></div>` : ''}
            </div>
            <div class="stat-box">
              <div class="stat-lbl">Guests Active</div>
              <div class="stat-val">${runCnt} / ${guests.length}</div>
              <div class="stat-sub">Uptime: ${this._esc(this._fmtUptime(pve.uptime))}</div>
            </div>
          </div>
        ` : `<div class="auth-prompt"><p>${this._esc(pve.error || 'Proxmox host unreachable')}</p></div>`}
      </div>

      ${storages.length > 0 ? `
        <div class="sec-lbl">Storage Pools</div>
        <div class="grid-3">
          ${storages.map((s) => {
            const attached = Array.isArray(s.attached_vms) ? s.attached_vms : [];
            const backups = Array.isArray(s.backups) ? s.backups : [];
            const isoCnt = Number(s.iso_count || 0);
            const chips = [];
            for (const av of attached) {
              const hasUsed = !av.is_cdrom && av.used_gb !== null && av.used_gb !== undefined;
              const szBase = (av.sizes && av.sizes.length) ? av.sizes.join('+') : '';
              const szTxt = av.is_cdrom
                ? ' · ISO'
                : (hasUsed
                  ? (szBase ? ` · ${this._fmtGb(av.used_gb)} / ${szBase}` : ` · ${this._fmtGb(av.used_gb)}`)
                  : (szBase ? ` · ${szBase}` : ''));
              const avTitle = `${av.name} (${(av.slots || []).join(', ')}${hasUsed ? ` · ${this._fmtGb(av.used_gb)} used${szBase ? ` of ${szBase}` : ''}` : ''})`;
              chips.push(`<span class="pve-attach-chip ${av.is_cdrom ? 'muted' : ''}" title="${this._esc(avTitle)}"><span class="dot ${av.status === 'running' ? 'on' : 'off'}"></span><span>${this._esc(av.name)}${this._esc(szTxt)}</span></span>`);
            }
            for (const bk of backups) {
              chips.push(`<span class="pve-attach-chip muted" title="Backups for ${this._esc(bk.name)}">📦 ${this._esc(bk.name)} (${bk.count})</span>`);
            }
            if (isoCnt > 0) {
              chips.push(`<span class="pve-attach-chip muted">💿 ${isoCnt} ISO${isoCnt === 1 ? '' : 's'}</span>`);
            }
            if (!chips.length) {
              chips.push(`<span class="pve-attach-chip muted">No VMs attached</span>`);
            }
            return `
              <div class="glass-card" style="padding:12px 13px;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                  <span style="font-size:13px;font-weight:800;white-space:normal;overflow-wrap:anywhere;line-height:1.25;min-width:0;">💾 ${this._esc(s.name)}</span>
                  <span class="net-pill ${s.pct > 85 ? 'warn' : ''}">${s.pct !== null ? `${s.pct}%` : this._esc(s.status)}</span>
                </div>
                <div class="stat-sub" style="margin-top:4px;">${s.used_gb !== null ? `${s.used_gb} / ${s.total_gb} GB` : ''}${s.plugintype ? ` · ${this._esc(s.plugintype)}` : ''}</div>
                ${s.pct !== null ? `<div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, s.pct)}%;background:${s.pct > 85 ? '#f59e0b' : '#38bdf8'};"></div></div>` : ''}
                <div class="pve-attach-strip">${chips.join('')}</div>
              </div>
            `;
          }).join('')}
        </div>
      ` : ''}

      <div class="sec-lbl">VMs &amp; LXC Containers (${guests.length})</div>
      <div class="grid-2">
        ${guests.length > 0 ? guests.map((g) => {
          const disks = Array.isArray(g.disks) ? g.disks : [];
          const primaryDisks = disks.filter((d) => !d.slot.startsWith('efidisk') && !d.slot.startsWith('tpmstate'));
          const shownDisks = primaryDisks.length ? primaryDisks : disks;
          const hasDiskUsed = g.disk_used_gb !== null && g.disk_used_gb !== undefined;
          const diskTotal = g.disk_total_gb !== null && g.disk_total_gb !== undefined ? g.disk_total_gb : g.disk_gb;
          const diskAlloc = g.disk_allocated_gb !== null && g.disk_allocated_gb !== undefined ? g.disk_allocated_gb : g.disk_gb;
          const hasDiskPct = g.disk_pct !== null && g.disk_pct !== undefined;
          const hasMemPct = g.mem_pct !== null && g.mem_pct !== undefined;
          const diskTitle = hasDiskUsed
            ? `${this._fmtGb(g.disk_used_gb)} / ${this._fmtGb(diskTotal)} used${hasDiskPct ? ` (${g.disk_pct}%)` : ''}${diskAlloc && diskTotal && diskAlloc > diskTotal + 1 ? ` · ${this._fmtGb(diskAlloc)} total allocated` : ''}`
            : (diskAlloc ? `${this._fmtGb(diskAlloc)} allocated (${g.status === 'running' ? 'guest agent unavailable' : 'VM stopped'})` : 'No disk reported');
          const diskBarColor = hasDiskPct ? (g.disk_pct >= 90 ? '#ef4444' : (g.disk_pct >= 80 ? '#f59e0b' : '#10b981')) : '#10b981';
          return `
            <div class="guest-card">
              <div class="guest-head">
                <div class="guest-title">
                  <span class="dot ${g.status === 'running' ? 'on' : 'off'}"></span>
                  <span>${this._esc(g.name)}</span>
                </div>
                <div style="display:flex;align-items:center;gap:6px;">
                  <span class="latency-badge">${this._esc(g.type)} ${this._esc(g.vmid)}</span>
                  <span class="net-pill ${g.status === 'running' ? '' : 'err'}">${this._esc(g.status)}</span>
                </div>
              </div>
              <div class="guest-meta-grid">
                <div><div class="stat-lbl">CPU</div><strong>${g.cpu_pct}%</strong>${g.maxcpu ? ` / ${g.maxcpu}c` : ''}</div>
                <div><div class="stat-lbl">Memory</div><strong>${this._fmtMb(g.mem_mb)}</strong>${g.maxmem_mb ? ` / ${this._fmtMb(g.maxmem_mb)}` : ''}</div>
                <div title="${this._esc(diskTitle)}">
                  <div class="stat-lbl">Storage</div>
                  ${hasDiskUsed
                    ? `<strong>${this._esc(this._fmtGb(g.disk_used_gb))}</strong>${diskTotal ? ` / ${this._esc(this._fmtGb(diskTotal))}` : ''}`
                    : (diskAlloc
                      ? `<strong>${this._esc(this._fmtGb(diskAlloc))}</strong> <span style="color:#94a3b8;font-size:10px;">alloc</span>`
                      : `<strong>—</strong>`)}
                </div>
                <div><div class="stat-lbl">Uptime</div><strong>${g.status === 'running' ? this._esc(this._fmtUptime(g.uptime)) : 'Stopped'}</strong></div>
              </div>
              ${(hasMemPct || hasDiskPct) ? `
                <div class="guest-bars ${hasMemPct && hasDiskPct ? '' : 'single'}">
                  ${hasMemPct ? `
                    <div class="guest-bar-item">
                      <div class="guest-bar-hdr"><span>RAM</span><span>${g.mem_pct}%</span></div>
                      <div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, g.mem_pct)}%;background:${g.mem_pct > 85 ? '#f59e0b' : '#a855f7'};"></div></div>
                    </div>
                  ` : ''}
                  ${hasDiskPct ? `
                    <div class="guest-bar-item">
                      <div class="guest-bar-hdr"><span>Disk</span><span>${g.disk_pct}%</span></div>
                      <div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, g.disk_pct)}%;background:${diskBarColor};"></div></div>
                    </div>
                  ` : ''}
                </div>
              ` : ''}
              <div class="guest-net-row">
                <div class="guest-net-live">
                  <span style="color:#94a3b8;font-size:10px;text-transform:uppercase;letter-spacing:0.04em;">Net</span>
                  <span style="color:#6ee7b7;">↓ ${this._esc(g.status === 'running' ? (g.net_in_bps !== null && g.net_in_bps !== undefined ? this._fmtRateBps(g.net_in_bps) : 'Sampling…') : '0 B/s')}</span>
                  <span style="color:#d8b4fe;">↑ ${this._esc(g.status === 'running' ? (g.net_out_bps !== null && g.net_out_bps !== undefined ? this._fmtRateBps(g.net_out_bps) : 'Sampling…') : '0 B/s')}</span>
                </div>
                <div class="guest-net-tot">
                  Total: ↓ ${this._esc(this._fmtBytes(g.net_in_bytes || 0))} · ↑ ${this._esc(this._fmtBytes(g.net_out_bytes || 0))}
                </div>
              </div>
              ${(shownDisks.length > 0 || g.lan_ip || g.tailscale_ip) ? `
                <div class="pve-attach-strip">
                  ${g.lan_ip ? `<span class="pve-attach-chip" title="LAN IP">🌐 ${this._esc(g.lan_ip)}</span>` : ''}
                  ${g.tailscale_ip ? `<span class="pve-attach-chip" style="border-color:rgba(16,185,129,0.4);color:#6ee7b7;" title="Tailscale VPN IP">🔒 ${this._esc(g.tailscale_ip)}</span>` : ''}
                  ${shownDisks.map((d) => {
                    const dHasUsed = !d.is_cdrom && d.used_gb !== null && d.used_gb !== undefined;
                    const dSzLabel = dHasUsed
                      ? `${this._fmtGb(d.used_gb)} / ${d.size || this._fmtGb(d.total_gb)}`
                      : (d.size || '');
                    const dTip = `${d.storage} (${d.slot}${dHasUsed ? `, ${this._fmtGb(d.used_gb)} used${d.pct !== null && d.pct !== undefined ? ` (${d.pct}%)` : ''}${d.size ? ` of ${d.size}` : ''}` : (d.size ? `, ${d.size}` : '')})`;
                    return `
                      <span class="pve-attach-chip ${d.is_cdrom ? 'muted' : ''}" title="${this._esc(dTip)}">
                        ${d.is_cdrom ? `💿 ${this._esc(d.storage)} · ISO` : `💾 ${this._esc(d.storage)} · ${this._esc(d.slot)}${dSzLabel ? ` (${this._esc(dSzLabel)})` : ''}`}
                      </span>
                    `;
                  }).join('')}
                </div>
              ` : ''}
            </div>
          `;
        }).join('') : `<div class="glass-card" style="font-size:12.5px;color:#94a3b8;">No VMs or LXC containers visible (check PVEAuditor role on path <code>/</code>).</div>`}
      </div>
    `;
  }

  // === Live Feed, LAN Clients & Setup Modal Renderers ===

  // Filters and renders up to 30 recent blocked DNS queries with synchronized temp-allow countdowns and 1-tap Allow/Temp 1m actions.
  _renderBlockedFeedRows() {
    const listEl = this.shadowRoot && this.shadowRoot.getElementById('blockedFeedList');
    if (!listEl) return;
    const feed = (this._data && Array.isArray(this._data.blocked_feed)) ? this._data.blocked_feed : [];
    const filt = this._feedFilter;
    const activeTemps = this._getActiveTempAllowsMap();
    const shown = filt
      ? feed.filter((r) =>
          String(r.domain || '').toLowerCase().includes(filt) ||
          String(r.client || '').toLowerCase().includes(filt) ||
          String(r.ip || '').toLowerCase().includes(filt) ||
          String(r.server || '').toLowerCase().includes(filt)
        )
      : feed;

    if (!shown.length) {
      listEl.innerHTML = `<div class="rank-row"><span class="rank-name" style="color:#64748b;">${filt ? 'No blocked queries match that filter.' : 'No recent blocked queries loaded yet.'}</span></div>`;
      return;
    }

    listEl.innerHTML = shown.slice(0, 30).map((r) => {
      const dom = String(r.domain || '');
      const domLow = dom.toLowerCase();
      const allowed = this._allowedRecently.has(domLow);
      const tempRem = activeTemps.get(domLow) || 0;
      return `
        <div class="feed-row">
          <div class="feed-main">
            <div class="feed-domain" title="${this._esc(dom)}">${this._esc(dom)}</div>
            <div class="feed-meta">${this._esc(r.client || r.ip)} · ${this._esc(r.server)} · ${this._esc(this._fmtClock(r.ts))}</div>
          </div>
          <div class="feed-actions">
            <button class="btn btn-sm btn-warn" data-temp-allow-dom="${this._esc(dom)}" ${this._busyAction || allowed ? 'disabled' : ''} title="Allow on both Pi-holes for 60s">${tempRem > 0 ? `⏱️ ${tempRem}s` : '⏱️ 1m'}</button>
            <button class="btn btn-sm ${allowed ? '' : 'btn-ok'}" data-allow-dom="${this._esc(dom)}" ${this._busyAction || allowed ? 'disabled' : ''} title="Permanently allow on both Pi-holes">${allowed ? 'Allowed ✓' : 'Allow'}</button>
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('[data-temp-allow-dom]').forEach((b) => {
      b.addEventListener('click', () => this._applyDomainRule('allow', b.getAttribute('data-temp-allow-dom'), 60));
    });
    listEl.querySelectorAll('[data-allow-dom]').forEach((b) => {
      b.addEventListener('click', () => this._applyDomainRule('allow', b.getAttribute('data-allow-dom'), 0));
    });
  }

  _fmtLastSeen(ts) {
    const n = Number(ts || 0);
    if (!n || n <= 1600000000) return 'Unknown';
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - n);
    if (diff < 60) return 'Just now';
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    const days = Math.floor(diff / 86400);
    if (days === 1) return 'Yesterday';
    if (days < 14) return `${days}d ago`;
    try {
      return new Date(n * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    } catch (_) {
      return `${days}d ago`;
    }
  }

  _fmtLastSeenFull(ts) {
    const n = Number(ts || 0);
    if (!n || n <= 1600000000) return 'Last seen timestamp unavailable';
    try {
      return `Last seen: ${new Date(n * 1000).toLocaleString()}`;
    } catch (_) {
      return '';
    }
  }

  // Triggers backend ASUS router integration reload and Pi-hole device table sync.
  async _syncLanFromRouter() {
    if (this._busyAction) return;
    this._busyAction = 'sync_lan';
    this._showToast('Syncing ASUS router & Pi-hole device tables...');
    this._updateUI();
    try {
      const resp = await this._apiGet('network_hub', { cmd: 'sync_lan' }, { raw: true });
      const json = await resp.json();
      if (json && json.ok) {
        this._showToast('Router device table synced.');
      } else {
        this._showToast(json?.error || 'Router sync failed.');
      }
    } catch (err) {
      this._showToast(`Sync failed: ${err.message || err}`);
    } finally {
      this._busyAction = '';
      await this._fetchNetworkStatus(false);
    }
  }

  // Removes a stale device entry from the persisted offline LAN clients list.
  async _forgetOfflineClient(mac, ip, name) {
    if (this._busyAction) return;
    this._busyAction = 'forget_client';
    try {
      const resp = await this._apiGet('network_hub', {
        cmd: 'forget_client',
        mac: mac || '',
        ip: ip || '',
      }, { raw: true });
      const json = await resp.json();
      if (json && json.ok) {
        this._showToast(`Removed "${name || mac || ip}" from offline list.`);
      } else {
        this._showToast(json?.error || 'Could not remove device.');
      }
    } catch (err) {
      this._showToast(`Remove failed: ${err.message || err}`);
    } finally {
      this._busyAction = '';
      await this._fetchNetworkStatus(false);
    }
  }

  // Filters and renders online (band/mesh/RSSI badges) and offline (vendor, last-seen, forget button) LAN device grids.
  _renderLanClientsRows() {
    const onGrid = this.shadowRoot && this.shadowRoot.getElementById('lanOnlineGrid');
    const offGrid = this.shadowRoot && this.shadowRoot.getElementById('lanOfflineGrid');
    const onBadge = this.shadowRoot && this.shadowRoot.getElementById('lanOnlineCount');
    const offBadge = this.shadowRoot && this.shadowRoot.getElementById('lanOfflineCount');
    if (!onGrid || !offGrid) return;

    const all = (this._data && Array.isArray(this._data.lan_clients)) ? this._data.lan_clients : [];
    const totalOn = all.filter((c) => c.connected !== false).length;
    const totalOff = all.length - totalOn;
    const filt = this._clientFilter;
    const matches = (c) => (
      String(c.name || '').toLowerCase().includes(filt) ||
      String(c.ip || '').toLowerCase().includes(filt) ||
      String(c.mac || '').toLowerCase().includes(filt) ||
      String(c.vendor || '').toLowerCase().includes(filt)
    );
    const shown = filt ? all.filter(matches) : all;
    const onShown = shown.filter((c) => c.connected !== false);
    const offShown = shown.filter((c) => c.connected === false);

    if (onBadge) onBadge.textContent = filt ? `${onShown.length} / ${totalOn}` : `${totalOn}`;
    if (offBadge) offBadge.textContent = filt ? `${offShown.length} / ${totalOff}` : `${totalOff}`;

    const renderOnlineRow = (c) => {
      const addr = c.ip || (c.mac ? String(c.mac).toUpperCase() : '—');
      const vPart = c.vendor ? ` · ${c.vendor}` : '';
      const bandPart = c.conn_band ? `${c.conn_band}${c.aimesh ? ' · Mesh' : ''}` : '';
      const rssiPart = (c.rssi !== null && c.rssi !== undefined) ? ` (${c.rssi} dBm)` : '';
      const tip = `${c.name}${vPart}${bandPart ? ` · ${bandPart}${rssiPart}` : ''} · ${c.ip || 'No IP'}${c.mac ? ` · ${String(c.mac).toUpperCase()}` : ''}`;
      return `
        <div class="client-row">
          <span class="client-name-wrap">
            <span class="dot on"></span>
            <span class="rank-name" title="${this._esc(tip)}">${this._esc(c.name)}</span>
          </span>
          <span style="display:inline-flex;align-items:center;gap:5px;flex-shrink:0;">
            ${bandPart ? `<span style="font-size:9.5px;font-weight:700;padding:1px 5px;border-radius:6px;background:rgba(56,189,248,0.12);border:1px solid rgba(56,189,248,0.28);color:#7dd3fc;" title="${this._esc(bandPart + rssiPart)}">${this._esc(c.aimesh ? `${c.conn_band}·M` : c.conn_band)}</span>` : ''}
            <span class="rank-cnt">${this._esc(addr)}</span>
          </span>
        </div>
      `;
    };

    const renderOfflineRow = (c) => {
      const addr = c.ip || (c.mac ? String(c.mac).toUpperCase() : '—');
      const vendor = c.vendor || 'Unknown Vendor';
      const seenRel = this._fmtLastSeen(c.last_seen);
      const seenFull = this._fmtLastSeenFull(c.last_seen);
      const tip = `${c.name} · ${vendor} · ${c.ip || 'No IP'}${c.mac ? ` · ${String(c.mac).toUpperCase()}` : ''} · ${seenFull}`;
      return `
        <div class="client-row offline">
          <div class="client-off-top">
            <span class="client-name-wrap">
              <span class="dot off"></span>
              <span class="rank-name" title="${this._esc(tip)}">${this._esc(c.name)}</span>
            </span>
            <span class="rank-cnt" title="${this._esc(c.mac ? String(c.mac).toUpperCase() : addr)}">${this._esc(addr)}</span>
            <button type="button" class="client-forget-btn" data-forget-mac="${this._esc(c.mac || '')}" data-forget-ip="${this._esc(c.ip || '')}" data-forget-name="${this._esc(c.name || '')}" title="Remove stale device from offline list">✕</button>
          </div>
          <div class="client-off-meta">
            <span class="client-vendor" title="${this._esc(vendor)}">${this._esc(vendor)}</span>
            <span class="client-seen" title="${this._esc(seenFull)}">Seen ${this._esc(seenRel)}</span>
          </div>
        </div>
      `;
    };

    onGrid.innerHTML = onShown.length
      ? onShown.map(renderOnlineRow).join('')
      : `<div class="client-row" style="color:#64748b;">${filt ? 'No matching online devices.' : 'No online devices.'}</div>`;

    offGrid.innerHTML = offShown.length
      ? offShown.map(renderOfflineRow).join('')
      : `<div class="client-row offline" style="color:#64748b;">${filt ? 'No matching offline devices.' : 'No offline devices.'}</div>`;

    offGrid.querySelectorAll('[data-forget-mac]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this._forgetOfflineClient(
          btn.getAttribute('data-forget-mac') || '',
          btn.getAttribute('data-forget-ip') || '',
          btn.getAttribute('data-forget-name') || ''
        );
      });
    });
  }

  // Renders the write-only Setup modal inside <hub-modal> for Pi-hole passwords, switch SNMP, Proxmox token, and Tailscale URL.
  _renderAuthModal() {
    if (!window.HubModal) return;
    if (!this._authModalOpen) {
      window.HubModal.closePortal('net-auth', true);
      return;
    }

    const portal = window.HubModal.getPortal('net-auth', {
      title: '🔑 Network Hub Setup',
      maxWidth: '540px',
      flush: false,
      extraCss: this._getAuthModalCss(),
      onClose: () => {
        this._authModalOpen = false;
        this._authFeedback = '';
      },
    });
    const box = portal.bodyEl;

    const piholes = (this._data && Array.isArray(this._data.piholes) && this._data.piholes.length >= 2)
      ? this._data.piholes
      : [
          { id: 'pihole1', name: 'pihole1', url: '', has_password: false },
          { id: 'pihole2', name: 'pihole2', url: '', has_password: false },
        ];
    const p1 = piholes[0];
    const p2 = piholes[1];
    const sw = (this._data && this._data.switch_snmp) || { has_community: false };
    const pve = (this._data && this._data.proxmox) || { url: '', token_id: '', has_secret: false };
    const ts = (this._data && this._data.tailscale) || { telemetry_url: '', telemetry_online: false };

    box.innerHTML = `
      <div class="modal-hint">
        Credentials are saved write-only to HA <code>/config/secrets.yaml</code> (hosts in <code>.storage/network_hub_config.json</code>).
      </div>
      <form id="phAuthForm" autocomplete="off">
        <div class="field-group">
          <div class="field-group-title">
            <span>Pi-hole 1</span>
            <span class="net-pill ${p1.has_password ? '' : 'warn'}">${p1.has_password ? 'Saved ✓' : 'Not Set'}</span>
          </div>
          <div class="field-row">
            <input class="inp" id="ph1Name" type="text" value="${this._esc(p1.name)}" placeholder="pihole1" />
            <input class="inp" id="ph1Url" type="text" value="${this._esc(p1.url)}" placeholder="http://192.168.1.22" />
          </div>
          <input class="inp" style="width:100%;" id="ph1Pass" type="password" placeholder="${p1.has_password ? 'Leave blank to keep saved App Password' : 'Pi-hole 1 App Password'}" autocomplete="new-password" />
        </div>

        <div class="field-group">
          <div class="field-group-title">
            <span>Pi-hole 2</span>
            <span class="net-pill ${p2.has_password ? '' : 'warn'}">${p2.has_password ? 'Saved ✓' : 'Not Set'}</span>
          </div>
          <div class="field-row">
            <input class="inp" id="ph2Name" type="text" value="${this._esc(p2.name)}" placeholder="pihole2" />
            <input class="inp" id="ph2Url" type="text" value="${this._esc(p2.url)}" placeholder="http://192.168.1.23" />
          </div>
          <input class="inp" style="width:100%;" id="ph2Pass" type="password" placeholder="${p2.has_password ? 'Leave blank to keep saved App Password' : 'Pi-hole 2 App Password'}" autocomplete="new-password" />
        </div>

        <div class="field-group">
          <div class="field-group-title">
            <span>Managed Switch SNMPv2c (${this._esc(sw.host || (window.HubProfile && window.HubProfile.getEnv('netgear_switch_host')) || 'configured in .env')})</span>
            <span class="net-pill ${sw.reachable ? '' : 'warn'}">${sw.reachable ? 'SNMP Active ✓' : 'Off / Waiting'}</span>
          </div>
          <input class="inp" style="width:100%;" id="swCommunity" type="password" placeholder="${sw.has_community ? 'Leave blank to keep saved SNMP Community' : 'SNMP Community'}" autocomplete="new-password" />
        </div>

        <div class="field-group">
          <div class="field-group-title">
            <span>Proxmox VE Host</span>
            <span class="net-pill ${pve.online ? '' : 'warn'}">${pve.online ? 'Connected ✓' : (pve.configured ? 'Error' : 'Optional')}</span>
          </div>
          <div class="field-row">
            <input class="inp" id="pveUrl" type="text" value="${this._esc(pve.url || '')}" placeholder="https://192.168.1.31:8006" />
            <input class="inp" id="pveTokId" type="text" value="${this._esc(pve.token_id || '')}" placeholder="root@pam!ha-net" />
          </div>
          <input class="inp" style="width:100%;" id="pveTokSec" type="password" placeholder="${pve.has_secret ? 'Leave blank to keep saved API Token Secret' : 'Proxmox API Token Secret'}" autocomplete="new-password" />
        </div>

        <div class="field-group">
          <div class="field-group-title">
            <span>Tailscale Local Telemetry</span>
            <span class="net-pill ${ts.telemetry_online ? '' : 'warn'}">${ts.telemetry_online ? 'Telemetry Live ✓' : 'Optional'}</span>
          </div>
          <input class="inp" style="width:100%;" id="tsTelemetryUrl" type="text" value="${this._esc(ts.telemetry_url || '')}" placeholder="Tailscale telemetry URL (:9129/status.json)" />
        </div>

        <div class="field-group" style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
          <div>
            <div style="font-size:12.5px;font-weight:800;">Mobile Outage &amp; Gravity Alerts</div>
            <div style="font-size:11px;color:#94a3b8;">Push to ${this._esc((this._data && this._data.alerts && this._data.alerts.target) || 'your mobile device')} if a server is offline &gt;2m</div>
          </div>
          <button type="button" class="btn btn-sm" id="testAlertBtn">🔔 Test Push</button>
        </div>

        ${this._authFeedback ? `<div class="modal-feedback">${this._esc(this._authFeedback)}</div>` : ''}

        <div class="modal-foot">
          <button type="button" class="btn" data-close-auth="1">Close</button>
          <button type="submit" class="btn btn-primary" ${this._authSaving ? 'disabled' : ''}>${this._authSaving ? 'Saving...' : 'Save & Test'}</button>
        </div>
      </form>
    `;

    const closeBtn = box.querySelector('[data-close-auth]');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => this._closeAuthModal());
    }
    const form = box.querySelector('#phAuthForm');
    if (form) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        void this._savePiholeAuth(form);
      });
    }
    const testBtn = box.querySelector('#testAlertBtn');
    if (testBtn) {
      testBtn.addEventListener('click', () => this._sendTestAlert());
    }
    portal.open();
  }

  // Copies the read-only Python/systemd Tailscale telemetry installer one-liner to clipboard for the Tailscale LXC.
  async _copyTailscaleInstallCmd() {
    const cmd = `cat <<'EOF' >/usr/local/bin/tailscale-telemetry.py
#!/usr/bin/env python3
import http.server, ipaddress, json, subprocess, time
C = {"ts": 0.0, "b": b"{}"}
def ok_ip(a):
    try:
        ip = ipaddress.ip_address(a)
        return ip.is_loopback or ip.is_private or (ip.version == 4 and ip in ipaddress.ip_network("100.64.0.0/10"))
    except Exception:
        return False
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): return
    def do_GET(self):
        if not ok_ip(self.client_address[0]):
            self.send_response(403); self.end_headers(); return
        if self.path.split("?",1)[0] not in ("/", "/status.json"):
            self.send_response(404); self.end_headers(); return
        now = time.monotonic()
        if now - C["ts"] >= 3.0 or C["b"] == b"{}":
            C["b"] = subprocess.check_output(["tailscale", "status", "--json"], timeout=5)
            C["ts"] = now
        self.send_response(200); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(C["b"]))); self.end_headers(); self.wfile.write(C["b"])
http.server.ThreadingHTTPServer(("0.0.0.0", 9129), H).serve_forever()
EOF
chmod +x /usr/local/bin/tailscale-telemetry.py && printf '[Unit]\\nDescription=Tailscale Local Telemetry\\nAfter=network-online.target tailscaled.service\\n[Service]\\nExecStart=/usr/bin/python3 /usr/local/bin/tailscale-telemetry.py\\nRestart=always\\nRestartSec=3\\n[Install]\\nWantedBy=multi-user.target\\n' >/etc/systemd/system/tailscale-telemetry.service && systemctl daemon-reload && systemctl enable --now tailscale-telemetry.service && curl -s http://127.0.0.1:9129/status.json | head -c 120 && echo ""`;
    try {
      await navigator.clipboard.writeText(cmd);
      this._showToast('📋 Copied! Paste into Proxmox LXC 103 (tailscale) Console.');
    } catch (_) {
      this._showToast('⚠️ Clipboard blocked over HTTP — copy from the setup instructions.');
    }
  }

  // === Main Reactive UI Renderer ===

  // Renders the active tab, preserving input focus/caret and inner list scroll offsets across 15s background polls.
  _updateUI() {
    if (!this._initialized || !this.shadowRoot) return;

    // Preserve active input focus/value if user is typing during background 15s poll
    const activeEl = this.shadowRoot.activeElement;
    const focusedId = activeEl && activeEl.id ? activeEl.id : null;
    const focusedVal = focusedId && 'value' in activeEl ? activeEl.value : null;

    // Sync active tab pill
    this.shadowRoot.querySelectorAll('#navTabs .nav-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === this._activeTab);
    });

    const alertsBtn = this.shadowRoot.getElementById('alertsToggleBtn');
    if (alertsBtn && this._data && this._data.alerts) {
      const on = Boolean(this._data.alerts.enabled);
      alertsBtn.textContent = on ? '🔔 Alerts ON' : '🔕 Alerts OFF';
      alertsBtn.className = `btn ${on ? 'btn-ok' : ''}`;
    }

    const pillEl = this.shadowRoot.getElementById('overallHealthPill');
    const contentEl = this.shadowRoot.getElementById('tabContent');

    if (!this._data) {
      if (pillEl) pillEl.textContent = this._loading ? 'Polling LAN...' : 'Offline';
      if (contentEl) contentEl.innerHTML = `<div class="glass-card" style="font-size:13px;color:${this._error ? '#fca5a5' : '#94a3b8'};">${this._esc(this._error || 'Checking routers, switch, Pi-hole v6, and Proxmox...')}</div>`;
      return;
    }

    const infra = this._data.infra || [];
    const piholes = this._data.piholes || [];
    const comb = this._data.combined || {};
    const allInfraUp = infra.every((i) => i.online);
    const allPhUp = piholes.every((p) => p.online);
    const anyAuthNeeded = piholes.some((p) => p.auth_required);
    if (pillEl) {
      if (!allInfraUp || !allPhUp) {
        pillEl.className = 'net-pill err';
        pillEl.textContent = 'Device Offline';
      } else if (anyAuthNeeded) {
        pillEl.className = 'net-pill warn';
        pillEl.textContent = 'Auth Needed';
      } else if (comb.any_authenticated && !comb.all_blocking_enabled) {
        pillEl.className = 'net-pill warn';
        pillEl.textContent = 'Blocking Paused';
      } else {
        pillEl.className = 'net-pill';
        pillEl.textContent = 'All Online';
      }
    }

    if (contentEl) {
      // Preserve scroll positions of scrollable lists across periodic polls
      const prevOnGrid = contentEl.querySelector('#lanOnlineGrid');
      const prevOffGrid = contentEl.querySelector('#lanOfflineGrid');
      const prevTsPeers = contentEl.querySelector('#tsPeersList');
      const prevFeedList = contentEl.querySelector('.feed-list');
      const savedOnScrollTop = prevOnGrid ? prevOnGrid.scrollTop : 0;
      const savedOnScrollLeft = prevOnGrid ? prevOnGrid.scrollLeft : 0;
      const savedOffScrollTop = prevOffGrid ? prevOffGrid.scrollTop : 0;
      const savedOffScrollLeft = prevOffGrid ? prevOffGrid.scrollLeft : 0;
      const savedTsScrollTop = prevTsPeers ? prevTsPeers.scrollTop : 0;
      const savedTsScrollLeft = prevTsPeers ? prevTsPeers.scrollLeft : 0;
      const savedFeedScrollTop = prevFeedList ? prevFeedList.scrollTop : 0;
      const savedFeedScrollLeft = prevFeedList ? prevFeedList.scrollLeft : 0;

      if (this._activeTab === 'network') {
        contentEl.innerHTML = '<hub-guest-wifi mode="card"></hub-guest-wifi>' + this._buildNetworkTabHtml();
        this._renderLanClientsRows();
        const nextOnGrid = contentEl.querySelector('#lanOnlineGrid');
        if (nextOnGrid && (savedOnScrollTop || savedOnScrollLeft)) {
          nextOnGrid.scrollTop = savedOnScrollTop;
          nextOnGrid.scrollLeft = savedOnScrollLeft;
        }
        const nextOffGrid = contentEl.querySelector('#lanOfflineGrid');
        if (nextOffGrid && (savedOffScrollTop || savedOffScrollLeft)) {
          nextOffGrid.scrollTop = savedOffScrollTop;
          nextOffGrid.scrollLeft = savedOffScrollLeft;
        }
        const nextTsPeers = contentEl.querySelector('#tsPeersList');
        if (nextTsPeers && (savedTsScrollTop || savedTsScrollLeft)) {
          nextTsPeers.scrollTop = savedTsScrollTop;
          nextTsPeers.scrollLeft = savedTsScrollLeft;
        }
      } else if (this._activeTab === 'pihole') {
        contentEl.innerHTML = this._buildPiholeTabHtml();
        this._renderBlockedFeedRows();
        const nextFeedList = contentEl.querySelector('.feed-list');
        if (nextFeedList && (savedFeedScrollTop || savedFeedScrollLeft)) {
          nextFeedList.scrollTop = savedFeedScrollTop;
          nextFeedList.scrollLeft = savedFeedScrollLeft;
        }
      } else if (this._activeTab === 'proxmox') {
        contentEl.innerHTML = this._buildProxmoxTabHtml();
      } else {
        contentEl.innerHTML = '<hub-guest-wifi mode="card"></hub-guest-wifi>' + this._buildOverviewTabHtml();
      }

      // Update temp allow chips in active tab
      const activeMap = this._getActiveTempAllowsMap();
      contentEl.querySelectorAll('[data-temp-bar]').forEach((bar) => this._populateTempBar(bar, activeMap));

      // Bind tab-scoped events
      contentEl.querySelectorAll('[data-jump-tab]').forEach((b) => {
        b.addEventListener('click', () => this._setActiveTab(b.getAttribute('data-jump-tab')));
      });
      contentEl.querySelectorAll('[data-open-auth]').forEach((b) => {
        b.addEventListener('click', () => this._openAuthModal());
      });
      contentEl.querySelectorAll('[data-blk-target]').forEach((b) => {
        b.addEventListener('click', () => {
          void this._setPiholeBlocking(
            b.getAttribute('data-blk-target'),
            b.getAttribute('data-blk-enable') === '1',
            Number.parseInt(b.getAttribute('data-blk-timer') || '0', 10)
          );
        });
      });
      contentEl.querySelectorAll('[data-ph-tab]').forEach((b) => {
        b.addEventListener('click', () => {
          this._activeDetailTab[b.getAttribute('data-ph-tab')] = b.getAttribute('data-tab-val');
          this._updateUI();
        });
      });

      const ovQuickBtn = contentEl.querySelector('#ovQuickTempBtn');
      if (ovQuickBtn) {
        ovQuickBtn.addEventListener('click', () => {
          const val = contentEl.querySelector('#ovQuickDomainInput')?.value || '';
          void this._applyDomainRule('allow', val, 60);
        });
      }
      const manTemp = contentEl.querySelector('#manualTempAllowBtn');
      if (manTemp) {
        manTemp.addEventListener('click', () => this._applyDomainRule('allow', contentEl.querySelector('#manualDomainInput')?.value || '', 60));
      }
      const manAllow = contentEl.querySelector('#manualAllowBtn');
      if (manAllow) {
        manAllow.addEventListener('click', () => this._applyDomainRule('allow', contentEl.querySelector('#manualDomainInput')?.value || '', 0));
      }
      const manBlock = contentEl.querySelector('#manualBlockBtn');
      if (manBlock) {
        manBlock.addEventListener('click', () => this._applyDomainRule('deny', contentEl.querySelector('#manualDomainInput')?.value || '', 0));
      }
      const feedInp = contentEl.querySelector('#feedFilterInput');
      if (feedInp) {
        feedInp.addEventListener('input', (e) => {
          this._feedFilter = String(e.target.value || '').trim().toLowerCase();
          this._renderBlockedFeedRows();
        });
      }
      const cliInp = contentEl.querySelector('#clientFilterInput');
      if (cliInp) {
        cliInp.addEventListener('input', (e) => {
          this._clientFilter = String(e.target.value || '').trim().toLowerCase();
          this._renderLanClientsRows();
        });
      }
      const syncLanBtn = contentEl.querySelector('#syncLanBtn');
      if (syncLanBtn) {
        syncLanBtn.addEventListener('click', () => this._syncLanFromRouter());
      }
      const copyTsSetupBtn = contentEl.querySelector('#copyTsSetupBtn');
      if (copyTsSetupBtn) {
        copyTsSetupBtn.addEventListener('click', () => this._copyTailscaleInstallCmd());
      }
      contentEl.querySelectorAll('[data-lan-toggle]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const which = btn.getAttribute('data-lan-toggle');
          if (which === 'online') {
            this._lanOnlineOpen = !this._lanOnlineOpen;
            const exp = contentEl.querySelector('#lanOnlineExp');
            if (exp) exp.classList.toggle('open', this._lanOnlineOpen);
            btn.setAttribute('aria-expanded', this._lanOnlineOpen ? 'true' : 'false');
          } else if (which === 'offline') {
            this._lanOfflineOpen = !this._lanOfflineOpen;
            const exp = contentEl.querySelector('#lanOfflineExp');
            if (exp) exp.classList.toggle('open', this._lanOfflineOpen);
            btn.setAttribute('aria-expanded', this._lanOfflineOpen ? 'true' : 'false');
          }
        });
      });

      // Restore focus & value if user was typing in an input
      if (focusedId) {
        const nextInp = this.shadowRoot.getElementById(focusedId);
        if (nextInp) {
          if (focusedVal !== null && 'value' in nextInp) nextInp.value = focusedVal;
          nextInp.focus();
          try {
            const len = nextInp.value.length;
            nextInp.setSelectionRange(len, len);
          } catch (_) {}
        }
      }
    }
  }

  getCardSize() {
    return 10;
  }
}

// === Card Registration & Hot-Upgrade Hook ===

const NETWORK_HUB_VER = 27;
window.HubCore.registerCard(
  'unified-network-hub',
  UnifiedNetworkHub,
  NETWORK_HUB_VER,
  {
    name: 'Unified Network & Pi-hole v6 Hub',
    description: 'Tabbed responsive Network, Pi-hole v6, and Proxmox VE monitoring console.',
  },
  (el) => {
    if ((el._networkHubVersion || 0) < NETWORK_HUB_VER) {
      el._networkHubVersion = NETWORK_HUB_VER;
      el._activeTab = el._activeTab || 'overview';
      el._feedFilter = el._feedFilter || '';
      el._clientFilter = el._clientFilter || '';
      if (typeof el._lanOnlineOpen !== 'boolean') el._lanOnlineOpen = true;
      if (typeof el._lanOfflineOpen !== 'boolean') el._lanOfflineOpen = false;
      el._allowedRecently = el._allowedRecently || new Set();
      el._renderSkeleton();
      el._initialized = true;
      el._fetchNetworkStatus(true);
    }
  }
);
