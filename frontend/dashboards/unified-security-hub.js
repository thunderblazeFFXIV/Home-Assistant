/**
 * Unified Security Scanner Hub
 * Custom Lovelace Panel Card: custom:unified-security-hub
 *
 * Responsive 5-tab security, unit test & code quality console
 * (Scan & Targets, History, Report Inspector, Code Quality, Test Results) backed by:
 *   - Air-gapped sec-scanner service (Proxmox LXC 105): Gitleaks, Semgrep & Vacuum
 *   - Home Hub Unit Test Suite: Pre-Sonar & on-demand coverage.xml + test reports
 *   - Local SonarQube Community Build: Direct Web API + local scanner runner
 */
(() => {
  // === Constants & Scanner / Severity Metadata ===
  const SECURITY_HUB_VER = 23;
  const TOOL_META = {
    gitleaks: { label: 'Gitleaks', icon: '🔑', desc: 'Secrets & credentials' },
    semgrep: { label: 'Semgrep', icon: '🔎', desc: 'Static code security (SAST)' },
    vacuum: { label: 'Vacuum', icon: '📐', desc: 'OpenAPI 3 / Swagger lint' },
  };
  const ALL_TOOL_META = {
    ...TOOL_META,
    sonarqube: { label: 'SonarQube', icon: '🧬', desc: 'SonarQube Quality Gate & deep code analysis (runs in parallel via local runner)' },
  };
  const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
  const SEV_META = {
    critical: { label: 'Critical', short: 'C', color: '#ef4444', bg: 'rgba(239, 68, 68, 0.16)', border: 'rgba(239, 68, 68, 0.48)' },
    high:     { label: 'High',     short: 'H', color: '#f97316', bg: 'rgba(249, 115, 22, 0.16)', border: 'rgba(249, 115, 22, 0.46)' },
    medium:   { label: 'Medium',   short: 'M', color: '#eab308', bg: 'rgba(234, 179, 8, 0.15)',  border: 'rgba(234, 179, 8, 0.45)' },
    low:      { label: 'Low',      short: 'L', color: '#38bdf8', bg: 'rgba(56, 189, 248, 0.15)', border: 'rgba(56, 189, 248, 0.42)' },
    info:     { label: 'Info',     short: 'I', color: '#94a3b8', bg: 'rgba(148, 163, 184, 0.14)', border: 'rgba(148, 163, 184, 0.35)' },
  };

  class UnifiedSecurityHub extends (window.HubCardBase || HTMLElement) {
    // === Lifecycle, State & Background Polling ===

    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._hass = null;
      this._config = {};
      this._version = SECURITY_HUB_VER;
      this._initialized = false;
      this._layout = 'desktop';
      this._unbindLayout = null;

      this._activeTab = 'launch'; // 'launch' | 'history' | 'report'
      let savedKpiScope = 'last_scan';
      try {
        const s = window.localStorage.getItem('hub_sec_kpi_scope_v1');
        if (s === 'overall' || s === 'last_scan') savedKpiScope = s;
      } catch (_) {}
      this._kpiScope = savedKpiScope; // 'last_scan' | 'overall'
      this._data = null;
      this._loading = true;
      this._error = '';
      this._busyTargetId = '';

      // Per-target selected tools map (targetId -> Set<string>)
      this._targetTools = {};

      // Upload card state
      this._uploadFile = null;
      this._uploadTargetName = '';
      this._uploadTools = new Set(['gitleaks', 'semgrep']);
      this._uploadBusy = false;
      this._dragActive = false;

      // History filters
      this._historyQuery = '';
      this._historyStatus = 'all';

      // Report inspector state
      this._selectedJobId = '';
      this._userSelectedJob = false;
      this._reportData = null;
      this._reportLoading = false;
      this._reportError = '';
      this._findingSev = 'all';
      this._findingTool = 'all';
      this._findingNewOnly = false;
      this._showSuppressedFindings = false;
      this._findingQuery = '';
      this._findingLimit = 80;

      // SonarQube Community Build state (direct API via security_hub)
      this._sonarData = null;
      this._sonarLoading = true;
      this._sonarError = '';
      this._sonarProjectKey = '';
      this._sonarSevFilter = 'all';
      this._sonarTypeFilter = 'all';
      this._showSuppressedSonar = false;
      this._sonarQuery = '';
      this._sonarDisplayLimit = 60;
      this._renderedSonarIssues = [];

      // Unit Test Results & Coverage state
      this._testData = null;
      this._testLoading = false;
      this._testRunning = false;
      this._testError = '';
      this._testSubTab = 'modules'; // 'modules' | 'tests'
      this._testQuery = '';
      this._testStatusFilter = 'all'; // 'all' | 'passed' | 'failed' | 'skipped'
      this._renderedTestItems = [];

      // Track recently submitted job to auto-open report on completion
      this._watchJobId = '';
      this._watchSonarJobId = '';

      // Polling timers
      this._pollTimer = null;
      this._fastPollTimer = null;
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
        this._renderSkeleton();
        this._initialized = true;
      }
    }

    connectedCallback() {
      if (!this._initialized) {
        this._renderSkeleton();
        this._initialized = true;
      }
      this._installPullToRefreshBlocker();
      this._bindResponsiveLayout((layout) => { this._layout = layout; });
      void this._fetchStatus(true);
      void this._fetchSonarStatus(true);
      void this._fetchTestResults(false);
      if (!this._pollTimer) {
        this._pollTimer = setInterval(() => {
          if (!document.hidden) void this._fetchStatus(false);
        }, 20000);
      }
      document.addEventListener('visibilitychange', this._boundVisRefresh);
    }

    disconnectedCallback() {
      if (this._pollTimer) {
        clearInterval(this._pollTimer);
        this._pollTimer = null;
      }
      this._stopFastPoll();
      this._unbindResponsiveLayout();
      document.removeEventListener('visibilitychange', this._boundVisRefresh);
      this._closePortals([
        'sec-config', 'sec-target', 'sec-finding', 'sec-export',
        'sec-suppressions', 'sec-sonar-project', 'sec-sonar-ncloc', 'sec-test-detail',
      ]);
    }

    // === Export Builders, Formatting & API Bridge ===

    // True when Report Inspector filters narrow the currently selected scan.
    _hasActiveFindingFilters(jobId) {
      if (!jobId || jobId !== this._selectedJobId) return false;
      return (
        this._findingSev !== 'all'
        || this._findingTool !== 'all'
        || Boolean(this._findingNewOnly)
        || Boolean(this._findingQuery.trim())
      );
    }

    _buildExportParams(jobId, format = 'md', useFilters = false, asDownload = false) {
      const params = {
        cmd: 'export',
        job_id: jobId,
        format,
      };
      if (asDownload) params.download = '1';
      if (useFilters && jobId === this._selectedJobId) {
        if (this._findingSev !== 'all') params.severity = this._findingSev;
        if (this._findingTool !== 'all') params.tool = this._findingTool;
        if (this._findingNewOnly) params.new_only = '1';
        if (this._findingQuery.trim()) params.q = this._findingQuery.trim();
      }
      return params;
    }

    _buildExportUrl(jobId, format = 'md', useFilters = false, asDownload = true) {
      const params = this._buildExportParams(jobId, format, useFilters, asDownload);
      if (window.HubApi && typeof window.HubApi.url === 'function') {
        return window.HubApi.url('security_hub', params, { nocache: false });
      }
      const qs = new URLSearchParams({ action: 'security_hub', ...params });
      return `/api/home_hub/status?${qs.toString()}`;
    }

    // Triggers a browser file download for a normalized MD, SARIF 2.1.0, or JSON scan report.
    _downloadExport(jobId, format = 'md', useFilters = false) {
      if (!jobId) return;
      const dlUrl = this._buildExportUrl(jobId, format, useFilters, true);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.target = '_blank';
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      this._toast(`⬇️ Downloading ${format.toUpperCase()} report…`, 'info', 2500);
    }

    // Fetches the generated Markdown remediation prompt and copies it to the clipboard.
    async _copyFixPrompt(jobId, useFilters = false) {
      if (!jobId) return;
      try {
        const res = await this._apiGet(this._buildExportParams(jobId, 'md', useFilters, false));
        if (!res || res.ok === false || !res.content) {
          throw new Error((res && res.error) || 'Export failed');
        }
        await this._copyText(
          res.content,
          `📋 Copied AI Fix Prompt (${res.count} finding${res.count === 1 ? '' : 's'}) — paste into your project!`
        );
      } catch (err) {
        this._toast(`❌ ${err.message || err}`, 'error', 4500);
      }
    }

    async _apiGet(params = {}) {
      if (window.HubApi && typeof window.HubApi.get === 'function') {
        return window.HubApi.get('security_hub', params);
      }
      const qs = new URLSearchParams({ action: 'security_hub', _t: String(Date.now()) });
      for (const [k, v] of Object.entries(params || {})) {
        if (v !== undefined && v !== null) qs.set(k, String(v));
      }
      const resp = await fetch(`/api/home_hub/status?${qs.toString()}`, { cache: 'no-store' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return resp.json();
    }

    // Routes large or mutating payloads (zip uploads, config saves, test runs) through HA WS services with POST fallback.
    async _apiServiceOrPost(svcName, cmd, payload = {}) {
      if (window.HubApi && typeof window.HubApi.serviceOrPost === 'function') {
        return window.HubApi.serviceOrPost(this._hass, svcName, 'security_hub', cmd, payload);
      }
      if (this._hass && typeof this._hass.callWS === 'function') {
        const wsRes = await this._hass.callWS({
          type: 'call_service',
          domain: 'home_hub',
          service: svcName,
          service_data: payload,
          return_response: true,
        });
        return wsRes && wsRes.response ? wsRes.response : wsRes;
      }
      const resp = await fetch(`/api/home_hub/status?action=security_hub&cmd=${encodeURIComponent(cmd)}&_t=${Date.now()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cmd, ...payload }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return resp.json();
    }

    _stripTrailingSlashes(url) {
      let s = String(url || '').trim();
      while (s.endsWith('/')) s = s.slice(0, -1);
      return s;
    }

    _fmtRelTime(isoStr) {
      if (!isoStr) return '—';
      const d = new Date(isoStr);
      if (Number.isNaN(d.getTime())) return String(isoStr);
      const diffSec = Math.round((Date.now() - d.getTime()) / 1000);
      if (diffSec < 15) return 'Just now';
      if (diffSec < 60) return `${diffSec}s ago`;
      if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
      if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
      return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    }

    _fmtTimestamp(isoStr) {
      if (!isoStr) return '—';
      const d = new Date(isoStr);
      if (Number.isNaN(d.getTime())) return String(isoStr);
      return d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    }

    _fmtDuration(sec) {
      if (sec === null || sec === undefined || Number.isNaN(Number(sec))) return '—';
      const s = Number(sec);
      if (s < 1) return `${Math.round(s * 1000)}ms`;
      if (s < 60) return `${s.toFixed(1)}s`;
      const m = Math.floor(s / 60);
      const r = Math.round(s % 60);
      return `${m}m ${r}s`;
    }

    _fmtBytes(b) {
      const n = Number(b || 0);
      if (!Number.isFinite(n) || n <= 0) return '0 B';
      if (n >= 1048576) return `${(n / 1048576).toFixed(2)} MB`;
      if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${Math.round(n)} B`;
    }

    _isActiveStatus(st) {
      return ['queued', 'running', 'pending', 'in_progress'].includes(String(st || '').toLowerCase());
    }

    // Lazily initializes and returns the per-target enabled scanner Set (Gitleaks and Semgrep for code, Vacuum for OpenAPI specs).
    _getToolsForTarget(target) {
      if (!target || !target.id) return new Set(['gitleaks', 'semgrep']);
      if (!this._targetTools[target.id]) {
        const defaults = Array.isArray(target.default_tools) && target.default_tools.length
          ? target.default_tools
          : (target.kind === 'openapi_url' ? ['vacuum'] : ['gitleaks', 'semgrep']);
        this._targetTools[target.id] = new Set(defaults);
      }
      return this._targetTools[target.id];
    }

    // Elevates polling to 2.5s while any sec-scanner job, SonarQube runner job, or unit test run is active.
    _startFastPoll() {
      if (this._fastPollTimer) return;
      this._fastPollTimer = setInterval(() => {
        if (!document.hidden) void this._fetchStatus(false, true);
      }, 2500);
    }

    _stopFastPoll() {
      if (this._fastPollTimer) {
        clearInterval(this._fastPollTimer);
        this._fastPollTimer = null;
      }
    }

    // === Scan Status Polling, Target Triggers & Archive Uploads ===

    // Polls status, toggles 2.5s fast-poll for active jobs, syncs fresh test runs, and auto-opens watched completed scans.
    async _fetchStatus(showLoading = false, fromFastPoll = false) {
      if (showLoading) {
        this._loading = true;
        this._updateUI();
      }
      try {
        const res = await this._apiGet({ cmd: 'status' });
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Failed to load Security Hub status');
        }
        this._data = res;
        this._error = '';

        const scans = Array.isArray(res.scans) ? res.scans : [];
        const sqRunnerJobs = Array.isArray(res.sonarqube && res.sonarqube.runner_jobs) ? res.sonarqube.runner_jobs : [];
        const trState = res.test_results || {};
        const hasActiveSec = scans.some((s) => this._isActiveStatus(s.status));
        const hasActiveSonar = sqRunnerJobs.some((j) => this._isActiveStatus(j.status));
        const hasActiveTests = Boolean(trState.running || this._testRunning);
        if (hasActiveSec || hasActiveSonar || hasActiveTests) {
          this._startFastPoll();
        } else {
          this._stopFastPoll();
        }

        // Sync detailed Test Results whenever a newer unit test run finishes
        const latestStatusRunAt = trState.latest_summary && trState.latest_summary.run_at;
        const loadedRunAt = this._testData && this._testData.latest && this._testData.latest.run_at;
        if (latestStatusRunAt && latestStatusRunAt !== loadedRunAt && !this._testLoading) {
          void this._fetchTestResults(false);
        }

        // Watch newly submitted SonarQube runner job: auto-refresh Code Quality tab when done
        if (this._watchSonarJobId) {
          const sqJob = sqRunnerJobs.find((j) => j.job_id === this._watchSonarJobId);
          if (sqJob && !this._isActiveStatus(sqJob.status)) {
            this._watchSonarJobId = '';
            if (sqJob.status === 'completed') {
              this._toast(
                sqJob.quality_gate_failed
                  ? `🧬 SonarQube finished (${sqJob.project_key}) — Quality Gate FAILED`
                  : `🧬 SonarQube analysis complete (${sqJob.project_key}) — Quality Gate refreshed!`,
                sqJob.quality_gate_failed ? 'warn' : 'success',
                5000
              );
              void this._fetchSonarStatus(false, sqJob.project_key || this._sonarProjectKey);
            } else {
              this._toast(`⚠️ SonarQube scan failed (${sqJob.project_key}): ${sqJob.error || 'see runner logs'}`, 'error', 6000);
            }
          }
        }

        // Watch newly submitted job: auto-open report once completed or failed
        if (this._watchJobId) {
          const watched = scans.find((s) => s.job_id === this._watchJobId);
          if (watched && !this._isActiveStatus(watched.status)) {
            const doneId = this._watchJobId;
            this._watchJobId = '';
            if (watched.status === 'completed') {
              const tot = (watched.counts && watched.counts.total) || 0;
              this._toast(
                tot === 0
                  ? `✅ Scan complete (${watched.target_name}) — 0 findings!`
                  : `🔍 Scan complete (${watched.target_name}) — ${tot} finding${tot === 1 ? '' : 's'}`,
                tot === 0 ? 'success' : ((watched.counts.critical || watched.counts.high) ? 'warn' : 'info'),
                5000
              );
            } else {
              this._toast(`⚠️ Scan ${watched.status} (${watched.target_name})`, 'error', 5000);
            }
            this._openReport(doneId, true);
            return;
          }
        }

        // If viewing an active report during fast poll, refresh report detail too
        if (fromFastPoll && this._activeTab === 'report' && this._selectedJobId) {
          const curScan = scans.find((s) => s.job_id === this._selectedJobId);
          if (curScan && (!this._reportData || this._reportData.scan.status !== curScan.status || this._isActiveStatus(curScan.status))) {
            void this._fetchReport(this._selectedJobId, false);
          }
        }

        // Default selector to the most recent scan unless user explicitly picked an older scan
        if (scans.length) {
          const newest = scans[0];
          const selectedStillExists = Boolean(
            this._selectedJobId && scans.some((s) => s.job_id === this._selectedJobId)
          );
          if ((!this._userSelectedJob || !selectedStillExists) && newest && newest.job_id) {
            const changed = this._selectedJobId !== newest.job_id;
            this._selectedJobId = newest.job_id;
            if (changed && this._activeTab === 'report') {
              void this._fetchReport(newest.job_id, false);
            }
          }
        }
      } catch (err) {
        this._error = String(err && err.message ? err.message : err);
      } finally {
        this._loading = false;
        this._updateUI();
      }
    }

    // Loads normalized findings and baseline diffs (+new / -resolved vs prior scan) for a specific job.
    async _fetchReport(jobId, showLoading = true) {
      if (!jobId) return;
      this._selectedJobId = jobId;
      if (showLoading) {
        this._reportLoading = true;
        this._reportError = '';
        this._updateUI();
      }
      try {
        const res = await this._apiGet({ cmd: 'scan_detail', job_id: jobId });
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Failed to load scan report');
        }
        this._reportData = res;
        this._reportError = '';
        if (res.scan && this._isActiveStatus(res.scan.status)) {
          this._startFastPoll();
        }
      } catch (err) {
        this._reportError = String(err && err.message ? err.message : err);
      } finally {
        this._reportLoading = false;
        this._updateUI();
      }
    }

    _openReport(jobId, switchTab = true) {
      if (!jobId) return;
      this._findingSev = 'all';
      this._findingTool = 'all';
      this._findingNewOnly = false;
      this._findingQuery = '';
      this._findingLimit = 80;
      if (switchTab) this._activeTab = 'report';
      void this._fetchReport(jobId, true);
    }

    // Dispatches a built-in or custom target scan (optionally running pre-Sonar unit tests + SonarQube in parallel).
    async _triggerTargetScan(targetId) {
      const targets = (this._data && this._data.targets) || [];
      const target = targets.find((t) => t.id === targetId);
      if (!target || this._busyTargetId) return;

      const selectedTools = Array.from(this._getToolsForTarget(target));
      if (!selectedTools.length) {
        this._toast('Select at least one scanner tool first.', 'warn');
        return;
      }

      this._busyTargetId = targetId;
      this._updateUI();
      try {
        const cmd = target.kind === 'openapi_url' ? 'scan_openapi' : 'scan_ha';
        const res = await this._apiGet({
          cmd,
          target_id: target.id,
          tools: selectedTools.join(','),
        });
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Failed to start scan');
        }
        const job = res.job || {};
        const sqJob = res.sonar_job || {};
        const pkg = res.packaging || {};
        const tr = res.test_run || null;
        const fileNote = pkg.files_packed ? ` (${pkg.files_packed} files, ${this._fmtBytes(pkg.zip_size)})` : '';
        const modeNote = (job.job_id && sqJob.job_id)
          ? ' (+ SonarQube)'
          : (sqJob.job_id ? ' (SonarQube)' : '');
        const testNote = tr && tr.counts
          ? ` · 🧪 ${tr.counts.passed}/${tr.counts.total} tests (${Number((tr.coverage && tr.coverage.percent) || 0).toFixed(1)}% cov)`
          : '';
        this._toast(`🚀 Scan queued: ${target.name}${modeNote}${testNote}${fileNote}`, 'success', 5200);
        if (res.test_error) {
          this._toast(`⚠️ Pre-Sonar tests: ${res.test_error}`, 'warn', 6000);
        }
        if (res.sonar_error) {
          this._toast(`⚠️ SonarQube runner: ${res.sonar_error}`, 'warn', 6000);
        }
        if (res.scanner_error) {
          this._toast(`⚠️ Sec-Scanner: ${res.scanner_error}`, 'warn', 6000);
        }
        if (tr) {
          void this._fetchTestResults(false);
        }
        if (job.job_id) {
          this._watchJobId = job.job_id;
          this._selectedJobId = job.job_id;
        }
        if (sqJob.job_id) {
          this._watchSonarJobId = sqJob.job_id;
        }
        this._startFastPoll();
        await this._fetchStatus(false);
      } catch (err) {
        this._toast(`❌ ${err.message || err}`, 'error', 5500);
      } finally {
        this._busyTargetId = '';
        this._updateUI();
      }
    }

    // Base64-encodes a dropped .zip or OpenAPI spec (<= 25 MB) and submits it over the WS service bridge.
    async _submitUploadedFile() {
      if (!this._uploadFile || this._uploadBusy) return;
      const file = this._uploadFile;
      if (file.size > 25 * 1024 * 1024) {
        this._toast('❌ File exceeds 25 MB limit.', 'error');
        return;
      }
      const tools = Array.from(this._uploadTools);
      if (!tools.length) {
        this._toast('Select at least one scanner tool.', 'warn');
        return;
      }
      const targetName = (this._uploadTargetName || file.name.replace(/\.[^.]+$/, '') || 'uploaded-target').trim();

      this._uploadBusy = true;
      this._updateUI();
      try {
        const b64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const raw = String(reader.result || '');
            const idx = raw.indexOf(',');
            resolve(idx >= 0 ? raw.slice(idx + 1) : raw);
          };
          reader.onerror = () => reject(new Error('Failed to read file'));
          reader.readAsDataURL(file);
        });

        const res = await this._apiServiceOrPost('security_upload_scan', 'scan_upload', {
          file_b64: b64,
          filename: file.name,
          target_name: targetName,
          tools: tools.join(','),
        });
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Upload scan failed');
        }
        const job = res.job || {};
        const sqJob = res.sonar_job || {};
        const modeNote = (job.job_id && sqJob.job_id)
          ? ' (+ SonarQube)'
          : (sqJob.job_id ? ' (SonarQube)' : '');
        this._toast(`🚀 Uploaded & queued: ${targetName}${modeNote}`, 'success', 4200);
        if (res.sonar_error) {
          this._toast(`⚠️ SonarQube runner: ${res.sonar_error}`, 'warn', 6000);
        }
        if (res.scanner_error) {
          this._toast(`⚠️ Sec-Scanner: ${res.scanner_error}`, 'warn', 6000);
        }
        this._uploadFile = null;
        this._uploadTargetName = '';
        if (job.job_id) {
          this._watchJobId = job.job_id;
          this._selectedJobId = job.job_id;
        }
        if (sqJob.job_id) {
          this._watchSonarJobId = sqJob.job_id;
        }
        this._startFastPoll();
        await this._fetchStatus(false);
      } catch (err) {
        this._toast(`❌ ${err.message || err}`, 'error', 5500);
      } finally {
        this._uploadBusy = false;
        this._updateUI();
      }
    }

    async _deleteCustomTarget(targetId, targetLabel) {
      try {
        const res = await this._apiGet({ cmd: 'delete_target', id: targetId });
        if (!res || res.ok === false) throw new Error((res && res.error) || 'Delete failed');
        this._toast(`Removed target "${targetLabel}"`, 'info');
        await this._fetchStatus(false);
      } catch (err) {
        this._toast(`❌ ${err.message || err}`, 'error');
      }
    }

    // === SonarQube Integration, Unit Test Runner & False-Positive Suppressions ===

    // Hides admin-only SonarQube & Unit Test controls for restricted accounts via HubAccess.
    _isHubRestricted() {
      if (!window.HubAccess) return false;
      if (typeof window.HubAccess.canUseSecurityAdmin === 'function') {
        return !window.HubAccess.canUseSecurityAdmin(this._hass);
      }
      return Boolean(typeof window.HubAccess.isRestricted === 'function' && window.HubAccess.isRestricted(this._hass));
    }

    // Fetches SonarQube server health, project list, quality gate, measures, and up to 2000 open issues.
    async _fetchSonarStatus(showLoading = false, projectKey = null) {
      if (this._isHubRestricted()) return;
      if (showLoading) {
        this._sonarLoading = true;
        this._updateUI();
      }
      const reqKey = projectKey !== null ? String(projectKey || '') : this._sonarProjectKey;
      try {
        const res = await this._apiGet({
          cmd: 'sonarqube_status',
          project_key: reqKey,
          limit: 2000,
        });
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Failed to load SonarQube status');
        }
        this._sonarData = res;
        this._sonarError = '';
        if (res.selected_project) {
          this._sonarProjectKey = res.selected_project;
        }
      } catch (err) {
        this._sonarError = String(err && err.message ? err.message : err);
      } finally {
        this._sonarLoading = false;
        this._updateUI();
      }
    }

    // Switches the active SonarQube project and resets severity/type/search filters.
    async _selectSonarProject(projectKey) {
      if (!projectKey || this._isHubRestricted()) return;
      this._sonarProjectKey = projectKey;
      this._sonarSevFilter = 'all';
      this._sonarTypeFilter = 'all';
      this._sonarQuery = '';
      this._sonarLoading = true;
      this._updateUI();
      try {
        const res = await this._apiGet({
          cmd: 'sonarqube_project',
          project_key: projectKey,
          limit: 2000,
        });
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Failed to load SonarQube project');
        }
        if (!this._sonarData) this._sonarData = { server: (this._data && this._data.sonarqube) || {}, projects: [] };
        this._sonarData.selected_project = projectKey;
        this._sonarData.summary = res.summary;
        this._sonarData.issues = Array.isArray(res.issues) ? res.issues : [];
        this._sonarData.total_issues = Number(res.total_issues || this._sonarData.issues.length);
        this._sonarData.suppressed_count = Number(res.suppressed_count || 0);
        this._sonarData.issues_error = res.issues_error || '';
        this._sonarError = '';
      } catch (err) {
        this._sonarError = String(err && err.message ? err.message : err);
      } finally {
        this._sonarLoading = false;
        this._updateUI();
      }
    }

    // Fetches the latest persisted unit test summary, module coverage breakdown, and recent run history.
    async _fetchTestResults(showLoading = false) {
      if (this._isHubRestricted()) return;
      if (showLoading) {
        this._testLoading = true;
        this._testError = '';
        this._updateUI();
      }
      try {
        const res = await this._apiGet({ cmd: 'test_results' });
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Failed to load unit test results');
        }
        this._testData = res;
        this._testError = '';
      } catch (err) {
        this._testError = String(err && err.message ? err.message : err);
      } finally {
        this._testLoading = false;
        this._updateUI();
      }
    }

    // Executes the Home Hub unit test suite via WS service and regenerates Cobertura coverage.xml for SonarQube.
    async _runUnitTests(allBackend = false) {
      if (this._isHubRestricted() || this._testRunning) return;
      this._testRunning = true;
      this._testError = '';
      this._startFastPoll();
      this._updateUI();
      try {
        const res = await this._apiServiceOrPost('security_run_tests', 'run_tests', {
          trigger: 'manual',
          all_backend: allBackend ? '1' : '0',
        });
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Unit test execution failed');
        }
        this._testData = res;
        const latest = res.latest || {};
        const c = latest.counts || {};
        const covPct = Number((latest.coverage && latest.coverage.percent) || 0).toFixed(1);
        this._toast(
          latest.passed
            ? `✅ Unit tests passed: ${c.passed || 0}/${c.total || 0} · ${covPct}% coverage (coverage.xml ready)`
            : `⚠️ Unit tests finished with issues: ${c.passed || 0}/${c.total || 0} passed · ${covPct}% coverage`,
          latest.passed ? 'success' : 'warn',
          5500
        );
        await this._fetchStatus(false);
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        this._testError = msg;
        this._toast(`❌ ${msg}`, 'error', 5500);
      } finally {
        this._testRunning = false;
        this._updateUI();
      }
    }

    _formatTestFailuresPrompt(failedTests) {
      const list = Array.isArray(failedTests) ? failedTests : [];
      const lines = [
        `Please fix the following ${list.length} failing Home Hub unit test${list.length === 1 ? '' : 's'} (re-run testing/run_tests.ps1 and keep coverage >= 80%):`,
        '',
      ];
      list.forEach((t, idx) => {
        lines.push(`${idx + 1}. [${String(t.status || 'failed').toUpperCase()}] \`${t.id || t.name}\` (${this._fmtDuration(t.duration_sec)})`);
        if (t.message) {
          lines.push('```text');
          lines.push(String(t.message).trim());
          lines.push('```');
        }
        lines.push('');
      });
      return lines.join('\n').trim();
    }

    _openTestDetailModal(testRec) {
      if (!window.HubModal || !testRec) return;
      const st = String(testRec.status || 'passed').toLowerCase();
      const icon = st === 'passed' ? '✅' : (st === 'skipped' ? '⏭️' : '❌');
      const portal = window.HubModal.getPortal('sec-test-detail', {
        title: `${icon} ${testRec.name || 'Unit Test'}`,
        maxWidth: '720px',
      });

      const body = document.createElement('div');
      body.innerHTML = `
        <style>
          .td-wrap { display: flex; flex-direction: column; gap: 12px; font-family: var(--ht-font-body, system-ui, sans-serif); color: #f8fafc; }
          .td-meta { display: flex; flex-wrap: wrap; gap: 8px; font-size: 12px; color: #cbd5e1; }
          .td-pill { padding: 3px 9px; border-radius: 999px; font-weight: 800; text-transform: uppercase; font-size: 11px; }
          .td-pass { background: rgba(16,185,129,0.16); border: 1px solid rgba(52,211,153,0.45); color: #6ee7b7; }
          .td-fail { background: rgba(239,68,68,0.18); border: 1px solid rgba(248,113,113,0.5); color: #fca5a5; }
          .td-skip { background: rgba(148,163,184,0.16); border: 1px solid rgba(148,163,184,0.4); color: #cbd5e1; }
          .td-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #7dd3fc; word-break: break-all; background: rgba(15,23,42,0.75); border: 1px solid rgba(148,163,184,0.2); border-radius: 10px; padding: 8px 10px; }
          .td-pre { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: #fecaca; background: rgba(2,6,23,0.85); border: 1px solid rgba(248,113,113,0.3); border-radius: 10px; padding: 10px 12px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; max-height: 360px; }
          .td-actions { display: flex; justify-content: flex-end; gap: 8px; }
          .td-btn { padding: 8px 14px; border-radius: 10px; border: 1px solid rgba(148,163,184,0.3); background: rgba(30,41,59,0.85); color: #f8fafc; font-weight: 700; font-size: 12.5px; cursor: pointer; }
          .td-btn.primary { background: var(--ht-accent-gradient, linear-gradient(135deg, #0ea5e9, #6366f1)); border-color: transparent; color: #fff; }
        </style>
        <div class="td-wrap">
          <div class="td-meta">
            <span class="td-pill ${st === 'passed' ? 'td-pass' : (st === 'skipped' ? 'td-skip' : 'td-fail')}">${this._esc(st)}</span>
            <span>Suite: <strong>${this._esc(testRec.suite || '—')}</strong></span>
            <span>Duration: <strong>${this._esc(this._fmtDuration(testRec.duration_sec))}</strong></span>
          </div>
          <div class="td-id">${this._esc(testRec.id || testRec.name || '')}</div>
          ${testRec.message ? `<pre class="td-pre">${this._esc(testRec.message)}</pre>` : `<div style="font-size:13px;color:#94a3b8;">No error output — test completed cleanly.</div>`}
          <div class="td-actions">
            ${(st === 'failed' || st === 'error') ? `<button type="button" class="td-btn primary" id="td-copy">🤖 Copy for Antigravity</button>` : ''}
            <button type="button" class="td-btn" id="td-close">Close</button>
          </div>
        </div>
      `;
      body.querySelector('#td-close').addEventListener('click', () => portal.close());
      const copyBtn = body.querySelector('#td-copy');
      if (copyBtn) {
        copyBtn.addEventListener('click', () => {
          void this._copyText(this._formatTestFailuresPrompt([testRec]), '🤖 Copied failing test for Antigravity!');
        });
      }
      portal.bodyEl.replaceChildren(body);
      portal.open();
    }

    // Renders an interactive folder/file/language Lines-of-Code breakdown modal fetched from SonarQube.
    async _openSonarNclocModal() {
      if (!window.HubModal || this._isHubRestricted()) return;
      const pKey = this._sonarProjectKey || (this._sonarData && this._sonarData.selected_project) || 'Home-Assistant';
      const portal = window.HubModal.getPortal('sec-sonar-ncloc', {
        title: `📊 Lines of Code Breakdown`,
        subtitle: `SonarQube component tree · ${pKey}`,
        maxWidth: '860px',
      });

      const body = document.createElement('div');
      body.innerHTML = `<div style="padding:28px;text-align:center;color:#94a3b8;font-family:var(--ht-font-body,system-ui,sans-serif);">⏳ Loading folder & file breakdown from SonarQube…</div>`;
      portal.bodyEl.replaceChildren(body);
      portal.open();

      let data = null;
      let errMsg = '';
      try {
        const res = await this._apiGet({ cmd: 'sonarqube_breakdown', project_key: pKey });
        if (!res || res.ok === false) throw new Error((res && res.error) || 'Failed to load breakdown');
        data = res;
      } catch (err) {
        errMsg = String(err && err.message ? err.message : err);
      }

      if (errMsg || !data) {
        body.innerHTML = `<div style="padding:20px;color:#fca5a5;font-family:var(--ht-font-body,system-ui,sans-serif);">❌ ${this._esc(errMsg || 'Unable to load Lines of Code breakdown.')}</div>`;
        return;
      }

      const langColors = {
        js: '#fbbf24',
        ts: '#38bdf8',
        py: '#60a5fa',
        yaml: '#a78bfa',
        yml: '#a78bfa',
        json: '#34d399',
        css: '#f472b6',
        html: '#fb923c',
        web: '#fb923c',
        sh: '#4ade80',
        xml: '#94a3b8',
      };
      const colorForLang = (l) => langColors[String(l || '').toLowerCase()] || '#94a3b8';

      let mode = 'folders'; // 'folders' | 'files'
      let activeFolder = '';
      let query = '';

      const renderModal = () => {
        const totalNcloc = Number(data.total_ncloc || 0);
        const totalFiles = Number(data.total_files || 0);
        const byLang = Array.isArray(data.by_language) ? data.by_language : [];
        const allFolders = Array.isArray(data.folders) ? data.folders : [];
        const allFiles = Array.isArray(data.files) ? data.files : [];
        const q = query.trim().toLowerCase();

        const filteredFolders = allFolders.filter((f) => !q || String(f.folder || '').toLowerCase().includes(q));
        const filteredFiles = allFiles.filter((f) => {
          if (activeFolder && f.folder !== activeFolder) return false;
          if (q && !`${f.path} ${f.language}`.toLowerCase().includes(q)) return false;
          return true;
        });

        body.innerHTML = `
          <style>
            .loc-wrap { display: flex; flex-direction: column; gap: 13px; font-family: var(--ht-font-body, system-ui, sans-serif); color: #f8fafc; }
            .loc-summary { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; background: rgba(15, 23, 42, 0.72); border: 1px solid rgba(148, 163, 184, 0.22); border-radius: 13px; padding: 12px 14px; }
            .loc-big { font-size: 22px; font-weight: 900; color: #f8fafc; }
            .loc-sub { font-size: 12px; color: #94a3b8; }
            .loc-bar-stack { display: flex; height: 10px; border-radius: 999px; overflow: hidden; background: rgba(148, 163, 184, 0.16); width: 100%; }
            .loc-lang-chips { display: flex; flex-wrap: wrap; gap: 7px; }
            .loc-lang-chip { display: inline-flex; align-items: center; gap: 6px; padding: 4px 9px; border-radius: 999px; font-size: 11.5px; font-weight: 700; background: rgba(15, 23, 42, 0.8); border: 1px solid rgba(148, 163, 184, 0.22); color: #e2e8f0; }
            .loc-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
            .loc-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
            .loc-chip { padding: 6px 11px; border-radius: 999px; border: 1px solid rgba(148, 163, 184, 0.28); background: rgba(15, 23, 42, 0.72); color: #cbd5e1; font-size: 12px; font-weight: 700; cursor: pointer; }
            .loc-chip.active { border-color: var(--ht-accent, #38bdf8); background: rgba(56, 189, 248, 0.2); color: #fff; }
            .loc-in { flex: 1 1 180px; min-width: 150px; padding: 7px 11px; border-radius: 10px; border: 1px solid rgba(148, 163, 184, 0.28); background: rgba(15, 23, 42, 0.85); color: #f8fafc; font-size: 12.5px; }
            .loc-tbl-wrap { width: 100%; max-height: 410px; overflow: auto; border-radius: 12px; border: 1px solid rgba(148, 163, 184, 0.2); background: rgba(15, 23, 42, 0.65); }
            .loc-tbl { width: 100%; border-collapse: collapse; font-size: 12.2px; text-align: left; }
            .loc-tbl th { position: sticky; top: 0; z-index: 1; padding: 9px 11px; font-size: 10.5px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; background: rgba(15, 23, 42, 0.96); border-bottom: 1px solid rgba(148, 163, 184, 0.2); white-space: nowrap; }
            .loc-tbl td { padding: 8px 11px; border-bottom: 1px solid rgba(148, 163, 184, 0.12); color: #e2e8f0; vertical-align: middle; }
            .loc-tbl tbody tr.clickable { cursor: pointer; }
            .loc-tbl tbody tr.clickable:hover { background: rgba(56, 189, 248, 0.11); }
            .loc-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.8px; word-break: break-all; }
            .loc-meter { display: flex; align-items: center; gap: 7px; min-width: 110px; }
            .loc-track { flex: 1; height: 6px; border-radius: 999px; background: rgba(148, 163, 184, 0.18); overflow: hidden; }
            .loc-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #38bdf8, #818cf8); }
            .loc-foot { display: flex; justify-content: flex-end; }
            .loc-btn { padding: 8px 15px; border-radius: 10px; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(30, 41, 59, 0.85); color: #f8fafc; font-size: 12.5px; font-weight: 700; cursor: pointer; }
          </style>
          <div class="loc-wrap">
            <div class="loc-summary">
              <div>
                <div class="loc-big">${totalNcloc.toLocaleString()} lines of code</div>
                <div class="loc-sub">Across ${totalFiles.toLocaleString()} analyzed file${totalFiles === 1 ? '' : 's'} in ${allFolders.length} folder${allFolders.length === 1 ? '' : 's'}</div>
              </div>
              <div class="loc-lang-chips">
                ${byLang.map((l) => `
                  <span class="loc-lang-chip">
                    <span class="loc-dot" style="background:${colorForLang(l.language)};"></span>
                    <span>${this._esc(String(l.language || '').toUpperCase())}</span>
                    <span style="color:#94a3b8;">${this._fmtCompactInt(l.ncloc)} (${Number(l.share_pct || 0).toFixed(1)}%)</span>
                  </span>
                `).join('')}
              </div>
              <div class="loc-bar-stack">
                ${byLang.map((l) => `<div style="width:${Math.max(0.5, Number(l.share_pct || 0))}%;background:${colorForLang(l.language)};" title="${this._esc(String(l.language).toUpperCase())}: ${Number(l.ncloc || 0).toLocaleString()} lines (${Number(l.share_pct || 0).toFixed(1)}%)"></div>`).join('')}
              </div>
            </div>

            <div class="loc-controls">
              <button type="button" class="loc-chip ${mode === 'folders' ? 'active' : ''}" id="loc-mode-folders">📁 By Folder (${allFolders.length})</button>
              <button type="button" class="loc-chip ${mode === 'files' ? 'active' : ''}" id="loc-mode-files">📄 Files (${activeFolder ? filteredFiles.length : allFiles.length})</button>
              ${activeFolder ? `<button type="button" class="loc-chip active" id="loc-clear-folder">✕ ${this._esc(activeFolder)}</button>` : ''}
              <input type="search" class="loc-in" id="loc-search" value="${this._esc(query)}" placeholder="${mode === 'folders' ? 'Filter folders…' : 'Filter files or language…'}" />
            </div>

            <div class="loc-tbl-wrap">
              ${mode === 'folders' ? `
                <table class="loc-tbl">
                  <thead>
                    <tr>
                      <th>Folder</th>
                      <th>Files</th>
                      <th>Lines (ncloc)</th>
                      <th>Share</th>
                      <th>Issues</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${filteredFolders.map((f) => {
                      const totIss = Number(f.bugs || 0) + Number(f.vulnerabilities || 0) + Number(f.code_smells || 0);
                      return `
                        <tr class="clickable" data-loc-folder="${this._esc(f.folder)}" title="Click to inspect files in ${this._esc(f.folder)}">
                          <td class="loc-mono" style="color:#7dd3fc;">📁 ${this._esc(f.folder)}</td>
                          <td>${Number(f.files || 0).toLocaleString()}</td>
                          <td style="font-weight:800;">${Number(f.ncloc || 0).toLocaleString()}</td>
                          <td>
                            <div class="loc-meter">
                              <div class="loc-track"><div class="loc-fill" style="width:${Math.min(100, Number(f.share_pct || 0))}%;"></div></div>
                              <span style="min-width:40px;text-align:right;font-weight:700;">${Number(f.share_pct || 0).toFixed(1)}%</span>
                            </div>
                          </td>
                          <td style="color:${totIss > 0 ? '#fbbf24' : '#6ee7b7'};white-space:nowrap;">${totIss > 0 ? `${totIss} (B:${f.bugs} V:${f.vulnerabilities} S:${f.code_smells})` : '0'}</td>
                        </tr>
                      `;
                    }).join('')}
                  </tbody>
                </table>
              ` : `
                <table class="loc-tbl">
                  <thead>
                    <tr>
                      <th>File</th>
                      <th>Lang</th>
                      <th>Lines (ncloc)</th>
                      <th>Share</th>
                      <th>Issues</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${filteredFiles.slice(0, 200).map((f) => {
                      const totIss = Number(f.bugs || 0) + Number(f.vulnerabilities || 0) + Number(f.code_smells || 0);
                      return `
                        <tr>
                          <td class="loc-mono" style="color:#e2e8f0;">${this._esc(f.path)}</td>
                          <td><span class="loc-lang-chip" style="padding:2px 7px;font-size:10.5px;"><span class="loc-dot" style="background:${colorForLang(f.language)};"></span>${this._esc(String(f.language || '').toUpperCase())}</span></td>
                          <td style="font-weight:800;">${Number(f.ncloc || 0).toLocaleString()}</td>
                          <td>
                            <div class="loc-meter">
                              <div class="loc-track"><div class="loc-fill" style="width:${Math.min(100, Number(f.share_pct || 0))}%;"></div></div>
                              <span style="min-width:40px;text-align:right;font-weight:700;">${Number(f.share_pct || 0).toFixed(1)}%</span>
                            </div>
                          </td>
                          <td style="color:${totIss > 0 ? '#fbbf24' : '#6ee7b7'};white-space:nowrap;">${totIss}</td>
                        </tr>
                      `;
                    }).join('')}
                  </tbody>
                </table>
              `}
            </div>

            <div class="loc-foot">
              <button type="button" class="loc-btn" id="loc-close">Close</button>
            </div>
          </div>
        `;

        const mFolders = body.querySelector('#loc-mode-folders');
        const mFiles = body.querySelector('#loc-mode-files');
        const clrFolder = body.querySelector('#loc-clear-folder');
        const searchIn = body.querySelector('#loc-search');
        if (mFolders) mFolders.addEventListener('click', () => { mode = 'folders'; activeFolder = ''; renderModal(); });
        if (mFiles) mFiles.addEventListener('click', () => { mode = 'files'; renderModal(); });
        if (clrFolder) clrFolder.addEventListener('click', () => { activeFolder = ''; mode = 'folders'; renderModal(); });
        if (searchIn) {
          searchIn.addEventListener('input', () => {
            query = searchIn.value;
            const pos = searchIn.selectionStart;
            renderModal();
            const nextIn = body.querySelector('#loc-search');
            if (nextIn) {
              nextIn.focus();
              if (typeof pos === 'number') {
                try { nextIn.setSelectionRange(pos, pos); } catch (_) {}
              }
            }
          });
        }
        body.querySelectorAll('[data-loc-folder]').forEach((row) => {
          row.addEventListener('click', () => {
            activeFolder = row.getAttribute('data-loc-folder') || '';
            mode = 'files';
            renderModal();
          });
        });
        const closeBtn = body.querySelector('#loc-close');
        if (closeBtn) closeBtn.addEventListener('click', () => portal.close());
      };

      renderModal();
    }

    // Provisions a new SonarQube project, auto-slugifying the project key until manually edited.
    _openNewSonarProjectModal() {
      if (!window.HubModal || this._isHubRestricted()) return;
      const portal = window.HubModal.getPortal('sec-sonar-project', {
        title: '➕ New SonarQube Project',
        maxWidth: '480px',
      });

      const body = document.createElement('div');
      body.innerHTML = `
        <style>
          .sq-form { display: flex; flex-direction: column; gap: 13px; font-family: var(--ht-font-body, system-ui, sans-serif); color: #f8fafc; }
          .sq-note { font-size: 12.5px; color: #cbd5e1; background: rgba(15, 23, 42, 0.65); border: 1px solid rgba(148, 163, 184, 0.2); border-radius: 12px; padding: 10px 12px; line-height: 1.45; }
          .sq-field { display: flex; flex-direction: column; gap: 5px; }
          .sq-label { font-size: 11.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: #94a3b8; }
          .sq-input { width: 100%; box-sizing: border-box; padding: 9px 12px; border-radius: 10px; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(15, 23, 42, 0.85); color: #f8fafc; font-size: 13.5px; }
          .sq-input.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
          .sq-err { font-size: 12.5px; color: #fca5a5; display: none; }
          .sq-err.show { display: block; }
          .sq-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 4px; }
          .sq-btn { padding: 9px 16px; border-radius: 10px; font-size: 13px; font-weight: 700; cursor: pointer; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(30, 41, 59, 0.85); color: #f8fafc; }
          .sq-btn.primary { background: var(--ht-accent-gradient, linear-gradient(135deg, #0ea5e9, #6366f1)); border-color: transparent; color: #fff; }
          .sq-btn:disabled { opacity: 0.55; cursor: not-allowed; }
        </style>
        <div class="sq-form">
          <div class="sq-note">
            Provisions a new project directly in SonarQube via <code>POST /api/projects/create</code> so you can run <code>sonar-scanner</code> against it immediately.
          </div>
          <div class="sq-field">
            <label class="sq-label">Project Display Name</label>
            <input class="sq-input" id="sq-name-in" placeholder="e.g., Home Hub" />
          </div>
          <div class="sq-field">
            <label class="sq-label">Project Key (unique ID)</label>
            <input class="sq-input mono" id="sq-key-in" placeholder="e.g., home-hub" />
          </div>
          <div class="sq-err" id="sq-err"></div>
          <div class="sq-actions">
            <button type="button" class="sq-btn" id="sq-cancel">Cancel</button>
            <button type="button" class="sq-btn primary" id="sq-create">Create Project</button>
          </div>
        </div>
      `;

      const nameIn = body.querySelector('#sq-name-in');
      const keyIn = body.querySelector('#sq-key-in');
      const errEl = body.querySelector('#sq-err');
      const createBtn = body.querySelector('#sq-create');
      let keyEdited = false;

      keyIn.addEventListener('input', () => { keyEdited = true; });
      nameIn.addEventListener('input', () => {
        if (!keyEdited) {
          let slug = nameIn.value
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9._:-]+/g, '-');
          while (slug.startsWith('-')) slug = slug.slice(1);
          while (slug.endsWith('-')) slug = slug.slice(0, -1);
          keyIn.value = slug;
        }
      });

      body.querySelector('#sq-cancel').addEventListener('click', () => portal.close());
      createBtn.addEventListener('click', async () => {
        const name = nameIn.value.trim();
        const projectKey = keyIn.value.trim();
        errEl.className = 'sq-err';
        if (!projectKey || !name) {
          errEl.textContent = 'Both Project Display Name and Project Key are required.';
          errEl.className = 'sq-err show';
          return;
        }
        createBtn.disabled = true;
        createBtn.textContent = 'Creating…';
        try {
          const res = await this._apiGet({
            cmd: 'sonarqube_create_project',
            project_key: projectKey,
            name,
          });
          if (!res || res.ok === false) {
            throw new Error((res && res.error) || 'Failed to create project');
          }
          this._toast(`✅ Created SonarQube project "${name}"`, 'success');
          portal.close();
          this._activeTab = 'sonarqube';
          await this._fetchSonarStatus(false, (res.project && res.project.key) || projectKey);
        } catch (err) {
          errEl.textContent = String(err.message || err);
          errEl.className = 'sq-err show';
        } finally {
          createBtn.disabled = false;
          createBtn.textContent = 'Create Project';
        }
      });

      portal.bodyEl.replaceChildren(body);
      portal.open();
    }

    _formatSingleSonarIssuePrompt(issue) {
      if (!issue) return '';
      const sq = this._sonarData || {};
      const projects = Array.isArray(sq.projects) ? sq.projects : [];
      const activeProj = projects.find((p) => p.key === this._sonarProjectKey) || null;
      const projLabel = (activeProj && activeProj.name) || this._sonarProjectKey || 'SonarQube Project';
      const loc = issue.file ? (issue.line ? `${issue.file}:${issue.line}` : issue.file) : (issue.component || 'unknown');
      const lines = [
        `Please review and fix this SonarQube issue in \`${projLabel}\` (\`${this._sonarProjectKey || ''}\`):`,
        '',
        `- **Severity:** ${issue.severity || 'INFO'} | **Type:** ${(issue.type || 'CODE_SMELL').replace(/_/g, ' ')}`,
        `- **Rule:** \`${issue.rule || 'unknown'}\``,
        `- **Location:** \`${loc}\``,
        `- **Message:** ${issue.message || ''}`,
      ];
      if (issue.effort) {
        lines.push(`- **Estimated Effort:** ${issue.effort}`);
      }
      lines.push('', 'Inspect the file around that line, implement a clean minimal fix preserving existing behavior, and verify there are no regressions.');
      return lines.join('\n');
    }

    // Formats a Markdown remediation plan grouping open SonarQube issues by file for AI assistants.
    _formatBulkSonarIssuesPrompt(issues) {
      const list = Array.isArray(issues) ? issues : [];
      const sq = this._sonarData || {};
      const projects = Array.isArray(sq.projects) ? sq.projects : [];
      const activeProj = projects.find((p) => p.key === this._sonarProjectKey) || null;
      const projLabel = (activeProj && activeProj.name) || this._sonarProjectKey || 'SonarQube Project';

      const byFile = new Map();
      for (const it of list) {
        const fp = it.file || it.component || '(general)';
        if (!byFile.has(fp)) byFile.set(fp, []);
        byFile.get(fp).push(it);
      }

      const lines = [
        `# SonarQube Remediation Plan — \`${projLabel}\` (\`${this._sonarProjectKey || ''}\`)`,
        '',
        `Please review and fix the following **${list.length}** open SonarQube issue${list.length === 1 ? '' : 's'} in this project.`,
        'For each issue, inspect the referenced file/line in context, apply a clean minimal fix (or explain if false positive), and preserve existing behavior.',
        '',
      ];
      for (const [fp, items] of byFile.entries()) {
        lines.push(`## \`${fp}\` (${items.length})`);
        lines.push('');
        for (const it of items) {
          const linePart = it.line ? `Line ${it.line}` : 'File-level';
          lines.push(`- [ ] **[${it.severity || 'INFO'} · ${(it.type || 'CODE_SMELL').replace(/_/g, ' ')}]** ${linePart} — \`${it.rule || ''}\`: ${it.message || ''}`);
        }
        lines.push('');
      }
      return lines.join('\n').trim() + '\n';
    }

    _getSuppressions() {
      if (this._data && Array.isArray(this._data.suppressions)) return this._data.suppressions;
      if (this._reportData && Array.isArray(this._reportData.suppressions)) return this._reportData.suppressions;
      if (this._sonarData && Array.isArray(this._sonarData.suppressions)) return this._sonarData.suppressions;
      return [];
    }

    // Persists a false-positive suppression rule, syncs SonarQube status if applicable, and refreshes all views.
    async _addSuppression({ source = 'scanner', rule_id = '', file = '', target = '', reason = '' }) {
      if (!rule_id) return false;
      try {
        const res = await this._apiGet({
          cmd: 'add_suppression',
          source,
          rule_id,
          file,
          target,
          project_key: this._sonarProjectKey || 'Home-Assistant',
          reason: reason || 'Accepted false positive',
        });
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Failed to save suppression');
        }
        if (this._data && Array.isArray(res.suppressions)) {
          this._data.suppressions = res.suppressions;
        }
        const sqSync = res.sonar_sync || null;
        const syncNote = sqSync && sqSync.transitioned > 0
          ? ` · 🧬 synced ${sqSync.transitioned} issue${sqSync.transitioned === 1 ? '' : 's'} to SonarQube`
          : '';
        this._toast(`🙈 Suppressed ${rule_id}${file ? ' in ' + file.split('/').pop() : ' (all files)'}${syncNote}`, 'success', 4200);
        const refreshes = [this._fetchStatus(true)];
        if (this._selectedJobId) refreshes.push(this._fetchReport(this._selectedJobId, false));
        if (this._sonarData) refreshes.push(this._fetchSonarStatus(true, this._sonarProjectKey));
        await Promise.all(refreshes);
        return true;
      } catch (err) {
        this._toast(`❌ ${err.message || err}`, 'error', 4500);
        return false;
      }
    }

    // Removes a suppression rule, reopens synced SonarQube issues if any, and refreshes all views.
    async _deleteSuppression(supId) {
      if (!supId) return false;
      try {
        const res = await this._apiGet({
          cmd: 'delete_suppression',
          id: supId,
          project_key: this._sonarProjectKey || 'Home-Assistant',
        });
        if (!res || res.ok === false) {
          throw new Error((res && res.error) || 'Failed to remove suppression');
        }
        if (this._data && Array.isArray(res.suppressions)) {
          this._data.suppressions = res.suppressions;
        }
        const sqSync = res.sonar_sync || null;
        const syncNote = sqSync && sqSync.reopened > 0
          ? ` · 🧬 reopened ${sqSync.reopened} in SonarQube`
          : '';
        this._toast(`↩️ Suppression removed — finding restored${syncNote}`, 'info', 3800);
        const refreshes = [this._fetchStatus(true)];
        if (this._selectedJobId) refreshes.push(this._fetchReport(this._selectedJobId, false));
        if (this._sonarData) refreshes.push(this._fetchSonarStatus(true, this._sonarProjectKey));
        await Promise.all(refreshes);
        return true;
      } catch (err) {
        this._toast(`❌ ${err.message || err}`, 'error', 4500);
        return false;
      }
    }

    _openSuppressionsModal() {
      if (!window.HubModal) return;
      const portal = window.HubModal.getPortal('sec-suppressions', {
        title: '🙈 Accepted False Positives',
        subtitle: 'Ignored across future scans, KPIs, exports & AI prompts',
        maxWidth: '720px',
      });

      const renderBody = () => {
        const list = this._getSuppressions();
        const body = document.createElement('div');
        body.innerHTML = `
          <style>
            .sp-wrap { display: flex; flex-direction: column; gap: 14px; font-family: var(--ht-font-body, system-ui, sans-serif); color: #f8fafc; }
            .sp-list { display: flex; flex-direction: column; gap: 9px; max-height: 360px; overflow-y: auto; }
            .sp-item { background: rgba(15, 23, 42, 0.85); border: 1px solid rgba(148, 163, 184, 0.22); border-radius: 12px; padding: 11px 13px; display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
            .sp-meta { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
            .sp-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
            .sp-badge { padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; text-transform: uppercase; background: rgba(168, 85, 247, 0.16); border: 1px solid rgba(192, 132, 252, 0.42); color: #d8b4fe; }
            .sp-badge.sq { background: rgba(56, 189, 248, 0.15); border-color: rgba(56, 189, 248, 0.42); color: #7dd3fc; }
            .sp-rule { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; font-weight: 700; color: #f8fafc; word-break: break-all; }
            .sp-file { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: #7dd3fc; word-break: break-all; }
            .sp-reason { font-size: 12.5px; color: #cbd5e1; line-height: 1.4; }
            .sp-form { background: rgba(15, 23, 42, 0.72); border: 1px solid rgba(148, 163, 184, 0.22); border-radius: 12px; padding: 12px; display: flex; flex-direction: column; gap: 9px; }
            .sp-grid { display: grid; grid-template-columns: 140px 1fr; gap: 8px; }
            .sp-in { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 9px; border: 1px solid rgba(148, 163, 184, 0.28); background: rgba(2, 6, 23, 0.8); color: #f8fafc; font-size: 12.5px; }
            .sp-btn { padding: 7px 12px; border-radius: 9px; font-size: 12px; font-weight: 700; cursor: pointer; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(30, 41, 59, 0.85); color: #f8fafc; white-space: nowrap; }
            .sp-btn.primary { background: var(--ht-accent-gradient, linear-gradient(135deg, #0ea5e9, #6366f1)); border-color: transparent; color: #fff; }
            .sp-btn.danger { border-color: rgba(248, 113, 113, 0.42); color: #fca5a5; }
            .sp-empty { text-align: center; padding: 20px; color: #94a3b8; font-size: 13px; }
            @media (max-width: 560px) { .sp-grid { grid-template-columns: 1fr; } .sp-item { flex-direction: column; } }
          </style>
          <div class="sp-wrap">
            ${list.length === 0 ? `<div class="sp-empty">No suppression rules configured yet.</div>` : `
              <div class="sp-list">
                ${list.map((s) => `
                  <div class="sp-item">
                    <div class="sp-meta">
                      <div class="sp-row">
                        <span class="sp-badge ${s.source === 'sonarqube' ? 'sq' : ''}">${s.source === 'sonarqube' ? '🧬 SonarQube' : (s.source === 'any' ? '🌐 Any' : '🔎 Scanner')}</span>
                        <span class="sp-rule">${this._esc(s.rule_id)}</span>
                      </div>
                      <div class="sp-file">${s.file ? `📄 ${this._esc(s.file)}` : '🌐 All files'}</div>
                      ${s.reason ? `<div class="sp-reason">${this._esc(s.reason)}</div>` : ''}
                    </div>
                    <button type="button" class="sp-btn danger" data-del-sup="${this._esc(s.id)}">↩️ Restore</button>
                  </div>
                `).join('')}
              </div>
            `}
            <div class="sp-form">
              <div style="font-size:12px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:0.05em;">+ Add False-Positive Rule</div>
              <div class="sp-grid">
                <select class="sp-in" id="sp-source">
                  <option value="scanner">🔎 Scanner</option>
                  <option value="sonarqube">🧬 SonarQube</option>
                  <option value="any">🌐 Any</option>
                </select>
                <input type="text" class="sp-in" id="sp-rule" placeholder="Rule ID (e.g. python:S5332 or rules.python...)" />
              </div>
              <input type="text" class="sp-in" id="sp-file" placeholder="File path (optional — leave blank to ignore rule across all files)" />
              <input type="text" class="sp-in" id="sp-reason" placeholder="Reason (e.g. Protocol-mandated or LAN-only endpoint)" />
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <button type="button" class="sp-btn" id="sp-sync-sonar" title="Push all SonarQube/Any rules directly to SonarQube so Quality Gate updates immediately">🧬 Sync to SonarQube</button>
                <div style="display:flex;gap:8px;">
                  <button type="button" class="sp-btn" id="sp-close">Close</button>
                  <button type="button" class="sp-btn primary" id="sp-add">Save Rule</button>
                </div>
              </div>
            </div>
          </div>
        `;

        const syncBtn = body.querySelector('#sp-sync-sonar');
        if (syncBtn) {
          syncBtn.addEventListener('click', async () => {
            syncBtn.disabled = true;
            syncBtn.textContent = '⏳ Syncing…';
            try {
              const res = await this._apiGet({
                cmd: 'sync_suppressions_sonarqube',
                project_key: this._sonarProjectKey || 'Home-Assistant',
              });
              if (!res || res.ok === false) throw new Error((res && res.error) || 'Sync failed');
              this._toast(
                res.transitioned > 0
                  ? `🧬 Synced ${res.transitioned} issue${res.transitioned === 1 ? '' : 's'} to SonarQube — Quality Gate refreshed!`
                  : '🧬 SonarQube is already up to date with all ignore rules.',
                'success',
                4200
              );
              await this._fetchSonarStatus(true, this._sonarProjectKey);
            } catch (err) {
              this._toast(`❌ ${err.message || err}`, 'error', 4500);
            } finally {
              syncBtn.disabled = false;
              syncBtn.textContent = '🧬 Sync to SonarQube';
            }
          });
        }

        body.querySelectorAll('[data-del-sup]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            const ok = await this._deleteSuppression(btn.getAttribute('data-del-sup'));
            if (ok) renderBody();
            else btn.disabled = false;
          });
        });
        body.querySelector('#sp-add').addEventListener('click', async () => {
          const ruleId = (body.querySelector('#sp-rule').value || '').trim();
          if (!ruleId) {
            this._toast('Enter a Rule ID to suppress', 'warn', 2800);
            return;
          }
          const ok = await this._addSuppression({
            source: body.querySelector('#sp-source').value,
            rule_id: ruleId,
            file: (body.querySelector('#sp-file').value || '').trim(),
            reason: (body.querySelector('#sp-reason').value || '').trim(),
          });
          if (ok) renderBody();
        });
        body.querySelector('#sp-close').addEventListener('click', () => portal.close());
        portal.bodyEl.replaceChildren(body);
      };

      renderBody();
      portal.open();
    }

    _openSonarIssueModal(issue) {
      if (!window.HubModal || !issue) return;
      const sm = SEV_META[issue.canonical_severity] || SEV_META.info;
      const loc = issue.file ? (issue.line ? `${issue.file}:${issue.line}` : issue.file) : (issue.component || '—');
      const sqUrl = this._stripTrailingSlashes(
        (this._sonarData && this._sonarData.server && this._sonarData.server.url)
        || (this._data && this._data.sonarqube && this._data.sonarqube.url)
        || ''
      );
      const issueUrl = sqUrl && this._sonarProjectKey && issue.key
        ? `${sqUrl}/project/issues?id=${encodeURIComponent(this._sonarProjectKey)}&open=${encodeURIComponent(issue.key)}`
        : sqUrl;

      const portal = window.HubModal.getPortal('sec-finding', {
        title: `🧬 ${issue.rule || 'SonarQube Issue'}`,
        maxWidth: '680px',
      });

      const body = document.createElement('div');
      body.innerHTML = `
        <style>
          .sf-wrap { display: flex; flex-direction: column; gap: 12px; font-family: var(--ht-font-body, system-ui, sans-serif); color: #f8fafc; }
          .sf-pills { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
          .sf-pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; }
          .sf-box { background: rgba(15, 23, 42, 0.8); border: 1px solid rgba(148, 163, 184, 0.22); border-radius: 12px; padding: 11px 13px; }
          .sf-lbl { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; margin-bottom: 5px; }
          .sf-loc { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: #7dd3fc; word-break: break-all; }
          .sf-msg { font-size: 13.5px; line-height: 1.5; color: #e2e8f0; white-space: pre-wrap; word-break: break-word; }
          .sf-in { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 9px; border: 1px solid rgba(148, 163, 184, 0.28); background: rgba(2, 6, 23, 0.8); color: #f8fafc; font-size: 12.5px; }
          .sf-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 2px; }
          .sf-btn { padding: 8px 13px; border-radius: 9px; font-size: 12.5px; font-weight: 700; cursor: pointer; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(30, 41, 59, 0.85); color: #f8fafc; text-decoration: none; display: inline-flex; align-items: center; gap: 5px; }
          .sf-btn.primary { background: var(--ht-accent-gradient, linear-gradient(135deg, #0ea5e9, #6366f1)); border-color: transparent; color: #fff; }
          .sf-btn.warn { border-color: rgba(192, 132, 252, 0.45); color: #d8b4fe; }
        </style>
        <div class="sf-wrap">
          <div class="sf-pills">
            <span class="sf-pill" style="background:${sm.bg};border:1px solid ${sm.border};color:${sm.color};">${this._esc(issue.severity || 'INFO')}</span>
            <span class="sf-pill" style="background:rgba(56,189,248,0.14);border:1px solid rgba(56,189,248,0.35);color:#7dd3fc;">${this._esc(issue.type || 'CODE_SMELL')}</span>
            ${issue.effort ? `<span class="sf-pill" style="background:rgba(148,163,184,0.14);border:1px solid rgba(148,163,184,0.3);color:#cbd5e1;">⏱ ${this._esc(issue.effort)}</span>` : ''}
            ${issue.suppressed ? `<span class="sf-pill" style="background:rgba(168,85,247,0.18);border:1px solid rgba(192,132,252,0.5);color:#d8b4fe;">🙈 SUPPRESSED</span>` : ''}
          </div>
          <div class="sf-box">
            <div class="sf-lbl">Location</div>
            <div class="sf-loc">${this._esc(loc)}</div>
          </div>
          <div class="sf-box">
            <div class="sf-lbl">Message</div>
            <div class="sf-msg">${this._esc(issue.message || 'No description provided.')}</div>
          </div>
          ${issue.suppressed ? `
            <div class="sf-box" style="border-color:rgba(192,132,252,0.38);">
              <div class="sf-lbl" style="color:#d8b4fe;">Suppression Reason</div>
              <div class="sf-msg">${this._esc(issue.suppression_reason || 'Accepted false positive')}</div>
            </div>
          ` : `
            <div class="sf-box">
              <div class="sf-lbl">Ignore False Positive (Optional Reason)</div>
              <input type="text" class="sf-in" id="sf-sup-reason" placeholder="e.g. Local LAN protocol / intentional design" />
              <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;">
                ${issue.file ? `<button type="button" class="sf-btn warn" id="sf-sup-file">🙈 Ignore in This File</button>` : ''}
                ${issue.rule ? `<button type="button" class="sf-btn warn" id="sf-sup-rule">🙈 Ignore Rule (All Files)</button>` : ''}
              </div>
            </div>
          `}
          <div class="sf-actions">
            ${issue.suppressed && issue.suppression_id ? `<button type="button" class="sf-btn warn" id="sf-unsup">↩️ Restore Issue</button>` : ''}
            <button type="button" class="sf-btn primary" id="sf-copy-prompt">🤖 Copy for Antigravity</button>
            ${loc !== '—' ? `<button type="button" class="sf-btn" id="sf-copy-loc">📋 Copy Path</button>` : ''}
            ${issue.rule ? `<button type="button" class="sf-btn" id="sf-copy-rule">📋 Copy Rule</button>` : ''}
            ${issueUrl ? `<a class="sf-btn" href="${this._esc(issueUrl)}" target="_blank" rel="noopener noreferrer">↗ SonarQube</a>` : ''}
            <button type="button" class="sf-btn" id="sf-close">Close</button>
          </div>
        </div>
      `;

      body.querySelector('#sf-copy-prompt').addEventListener('click', () => {
        void this._copyText(this._formatSingleSonarIssuePrompt(issue), '🤖 Copied issue prompt for Antigravity!');
      });
      const supFileBtn = body.querySelector('#sf-sup-file');
      if (supFileBtn) {
        supFileBtn.addEventListener('click', async () => {
          const reason = (body.querySelector('#sf-sup-reason') && body.querySelector('#sf-sup-reason').value || '').trim();
          const ok = await this._addSuppression({ source: 'sonarqube', rule_id: issue.rule, file: issue.file || '', reason });
          if (ok) portal.close();
        });
      }
      const supRuleBtn = body.querySelector('#sf-sup-rule');
      if (supRuleBtn) {
        supRuleBtn.addEventListener('click', async () => {
          const reason = (body.querySelector('#sf-sup-reason') && body.querySelector('#sf-sup-reason').value || '').trim();
          const ok = await this._addSuppression({ source: 'sonarqube', rule_id: issue.rule, file: '', reason });
          if (ok) portal.close();
        });
      }
      const unsupBtn = body.querySelector('#sf-unsup');
      if (unsupBtn) {
        unsupBtn.addEventListener('click', async () => {
          const ok = await this._deleteSuppression(issue.suppression_id);
          if (ok) portal.close();
        });
      }
      const copyLoc = body.querySelector('#sf-copy-loc');
      if (copyLoc) copyLoc.addEventListener('click', () => { void this._copyText(loc, 'Copied path to clipboard'); });
      const copyRule = body.querySelector('#sf-copy-rule');
      if (copyRule) copyRule.addEventListener('click', () => { void this._copyText(issue.rule, 'Copied rule ID to clipboard'); });
      body.querySelector('#sf-close').addEventListener('click', () => portal.close());
      portal.bodyEl.replaceChildren(body);
      portal.open();
    }

    // === Modals (<hub-modal> Portals) ===

    // Edits non-secret service URLs (/config/.env) and secret API keys (/config/secrets.yaml) with live verification.
    _openConfigModal() {
      if (!window.HubModal) return;
      const scanner = (this._data && this._data.scanner) || {};
      const sonar = (this._sonarData && this._sonarData.server) || (this._data && this._data.sonarqube) || {};
      const sonarRunner = (this._data && this._data.sonarqube && this._data.sonarqube.runner)
        || (this._sonarData && this._sonarData.runner)
        || {};
      const portal = window.HubModal.getPortal('sec-config', {
        title: '⚙️ Security & SonarQube Config',
        subtitle: 'Proxmox LXC 105 & SonarQube Community Build',
        maxWidth: '540px',
      });

      const body = document.createElement('div');
      body.innerHTML = `
        <style>
          .sc-form { display: flex; flex-direction: column; gap: 13px; font-family: var(--ht-font-body, system-ui, sans-serif); color: #f8fafc; }
          .sc-note { font-size: 12.5px; line-height: 1.5; color: #cbd5e1; background: rgba(15, 23, 42, 0.65); border: 1px solid rgba(148, 163, 184, 0.2); border-radius: 12px; padding: 10px 12px; }
          .sc-sep { border: 0; border-top: 1px solid rgba(148, 163, 184, 0.16); margin: 2px 0; }
          .sc-field { display: flex; flex-direction: column; gap: 5px; }
          .sc-label { font-size: 11.5px; font-weight: 700; letter-spacing: 0.03em; color: #94a3b8; text-transform: uppercase; }
          .sc-input { width: 100%; box-sizing: border-box; padding: 9px 12px; border-radius: 10px; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(15, 23, 42, 0.85); color: #f8fafc; font-size: 13px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
          .sc-input:focus { outline: none; border-color: var(--ht-accent, #38bdf8); box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.2); }
          .sc-status { font-size: 12.5px; font-weight: 600; padding: 8px 12px; border-radius: 10px; display: none; }
          .sc-status.show { display: block; }
          .sc-status.ok { background: rgba(16, 185, 129, 0.16); border: 1px solid rgba(52, 211, 153, 0.45); color: #6ee7b7; }
          .sc-status.err { background: rgba(239, 68, 68, 0.16); border: 1px solid rgba(248, 113, 113, 0.45); color: #fca5a5; }
          .sc-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 4px; }
          .sc-btn { padding: 9px 16px; border-radius: 10px; font-size: 13px; font-weight: 700; cursor: pointer; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(30, 41, 59, 0.85); color: #f8fafc; }
          .sc-btn.primary { background: var(--ht-accent-gradient, linear-gradient(135deg, #0ea5e9, #6366f1)); border-color: transparent; color: #ffffff; }
          .sc-btn:disabled { opacity: 0.55; cursor: not-allowed; }
        </style>
        <div class="sc-form">
          <div class="sc-note">
            <strong>Security hygiene:</strong> URLs are stored in <code>/config/.env</code> (<code>SEC_SCANNER_URL</code>, <code>SONARQUBE_URL</code>) and tokens strictly in <code>/config/secrets.yaml</code> (<code>sec_scanner_api_key</code>, <code>sonarqube_api_key</code>, mode 0600).
          </div>
          <div class="sc-field">
            <label class="sc-label">Sec-Scanner URL (<code>SEC_SCANNER_URL</code>)</label>
            <input class="sc-input" id="sc-url-in" type="url" value="${this._esc(scanner.url || '')}" placeholder="Configured in /config/.env (SEC_SCANNER_URL)" />
          </div>
          <div class="sc-field">
            <label class="sc-label">Sec-Scanner X-API-Key — ${scanner.api_key_configured ? '✅ Configured' : '⚠️ Not Set'}</label>
            <input class="sc-input" id="sc-key-in" type="password" autocomplete="off" placeholder="${scanner.api_key_configured ? 'Leave blank to keep existing key' : 'Paste sec_scanner_api_key'}" />
          </div>
          <hr class="sc-sep" />
          <div class="sc-field">
            <label class="sc-label">SonarQube URL (<code>SONARQUBE_URL</code>)</label>
            <input class="sc-input" id="sc-sq-url-in" type="url" value="${this._esc(sonar.url || '')}" placeholder="Configured in /config/.env (SONARQUBE_URL)" />
          </div>
          <div class="sc-field">
            <label class="sc-label">SonarQube Scanner Runner URL (<code>SONARQUBE_RUNNER_URL</code>)</label>
            <input class="sc-input" id="sc-sq-runner-in" type="url" value="${this._esc(sonarRunner.url || '')}" placeholder="Configured in /config/.env (SONARQUBE_RUNNER_URL)" />
          </div>
          <div class="sc-field">
            <label class="sc-label">SonarQube Token (<code>sonarqube_api_key</code>) — ${sonar.api_key_configured ? '✅ Configured' : '⚠️ Not Set'}</label>
            <input class="sc-input" id="sc-sq-key-in" type="password" autocomplete="off" placeholder="${sonar.api_key_configured ? 'Leave blank to keep existing token' : 'Paste sonarqube_api_key'}" />
          </div>
          <div class="sc-status" id="sc-cfg-status"></div>
          <div class="sc-actions">
            <button type="button" class="sc-btn" id="sc-cancel-btn">Close</button>
            <button type="button" class="sc-btn primary" id="sc-save-btn">Save & Verify</button>
          </div>
        </div>
      `;

      const statusEl = body.querySelector('#sc-cfg-status');
      const saveBtn = body.querySelector('#sc-save-btn');
      body.querySelector('#sc-cancel-btn').addEventListener('click', () => portal.close());
      saveBtn.addEventListener('click', async () => {
        const scannerUrl = body.querySelector('#sc-url-in').value.trim();
        const apiKey = body.querySelector('#sc-key-in').value.trim();
        const sqUrl = body.querySelector('#sc-sq-url-in').value.trim();
        const sqRunnerUrl = body.querySelector('#sc-sq-runner-in').value.trim();
        const sqKey = body.querySelector('#sc-sq-key-in').value.trim();
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving…';
        statusEl.className = 'sc-status';
        try {
          const res = await this._apiServiceOrPost('security_save_config', 'save_config', {
            scanner_url: scannerUrl,
            api_key: apiKey,
            sonarqube_url: sqUrl,
            sonarqube_runner_url: sqRunnerUrl,
            sonarqube_api_key: sqKey,
          });
          if (!res || res.ok === false) {
            throw new Error((res && res.error) || 'Failed to save configuration');
          }
          const sc = res.scanner || {};
          const sq = res.sonarqube || {};
          const sqr = sq.runner || {};
          const scMsg = sc.online ? `Sec-Scanner: ✅ Online` : `Sec-Scanner: ❌ Offline`;
          const sqMsg = sq.online ? `SonarQube: ✅ UP${sq.version ? ' v' + sq.version : ''}` : `SonarQube: ❌ Offline`;
          const srMsg = sqr.online ? `Runner: ✅ Ready` : `Runner: ❌ Offline`;
          statusEl.textContent = `${scMsg} · ${sqMsg} · ${srMsg}`;
          statusEl.className = (sc.online || sq.online) ? 'sc-status show ok' : 'sc-status show err';
          this._toast('✅ Security configuration saved', 'success');
          await Promise.all([this._fetchStatus(false), this._fetchSonarStatus(false)]);
        } catch (err) {
          statusEl.textContent = `❌ ${err.message || err}`;
          statusEl.className = 'sc-status show err';
        } finally {
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save & Verify';
        }
      });

      portal.bodyEl.replaceChildren(body);
      portal.open();
    }

    // Creates a custom LAN OpenAPI URL or HA /config subfolder target with sensible default scanner checkboxes.
    _openAddTargetModal() {
      if (!window.HubModal) return;
      const portal = window.HubModal.getPortal('sec-target', {
        title: '➕ Add Custom Scan Target',
        subtitle: 'Scan another LAN OpenAPI spec or Home Assistant folder',
        maxWidth: '520px',
      });

      const body = document.createElement('div');
      body.innerHTML = `
        <style>
          .st-form { display: flex; flex-direction: column; gap: 13px; font-family: var(--ht-font-body, system-ui, sans-serif); color: #f8fafc; }
          .st-field { display: flex; flex-direction: column; gap: 5px; }
          .st-label { font-size: 11.5px; font-weight: 700; letter-spacing: 0.04em; color: #94a3b8; text-transform: uppercase; }
          .st-input, .st-select { width: 100%; box-sizing: border-box; padding: 9px 12px; border-radius: 10px; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(15, 23, 42, 0.85); color: #f8fafc; font-size: 13.5px; }
          .st-tools { display: flex; flex-wrap: wrap; gap: 8px; }
          .st-tool-lbl { display: inline-flex; align-items: center; gap: 6px; padding: 6px 11px; border-radius: 999px; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(30, 41, 59, 0.7); font-size: 12.5px; font-weight: 600; cursor: pointer; }
          .st-err { font-size: 12.5px; color: #fca5a5; display: none; }
          .st-err.show { display: block; }
          .st-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 4px; }
          .st-btn { padding: 9px 16px; border-radius: 10px; font-size: 13px; font-weight: 700; cursor: pointer; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(30, 41, 59, 0.85); color: #f8fafc; }
          .st-btn.primary { background: var(--ht-accent-gradient, linear-gradient(135deg, #0ea5e9, #6366f1)); border-color: transparent; color: #fff; }
        </style>
        <div class="st-form">
          <div class="st-field">
            <label class="st-label">Target Type</label>
            <select class="st-select" id="st-kind">
              <option value="openapi_url">📐 LAN OpenAPI Spec URL (Vacuum)</option>
              <option value="ha_path">📁 Home Assistant /config Subfolder</option>
            </select>
          </div>
          <div class="st-field">
            <label class="st-label">Display Name</label>
            <input class="st-input" id="st-name" placeholder="e.g., Paperless API or HA Custom Scripts" />
          </div>
          <div class="st-field" id="st-url-wrap">
            <label class="st-label">LAN OpenAPI URL (RFC1918 / Tailscale / .local)</label>
            <input class="st-input" id="st-url" placeholder="LAN OpenAPI spec URL (e.g. host:8000/openapi.json)" />
          </div>
          <div class="st-field" id="st-path-wrap" style="display:none;">
            <label class="st-label">Relative Path inside HA /config</label>
            <input class="st-input" id="st-path" placeholder="e.g., custom_components or packages" />
          </div>
          <div class="st-field">
            <label class="st-label">Default Scanners</label>
            <div class="st-tools">
              <label class="st-tool-lbl"><input type="checkbox" value="gitleaks" /> 🔑 Gitleaks</label>
              <label class="st-tool-lbl"><input type="checkbox" value="semgrep" /> 🔎 Semgrep</label>
              <label class="st-tool-lbl"><input type="checkbox" value="vacuum" checked /> 📐 Vacuum</label>
            </div>
          </div>
          <div class="st-err" id="st-err"></div>
          <div class="st-actions">
            <button type="button" class="st-btn" id="st-cancel">Cancel</button>
            <button type="button" class="st-btn primary" id="st-save">Save Target</button>
          </div>
        </div>
      `;

      const kindSel = body.querySelector('#st-kind');
      const urlWrap = body.querySelector('#st-url-wrap');
      const pathWrap = body.querySelector('#st-path-wrap');
      const errEl = body.querySelector('#st-err');
      const saveBtn = body.querySelector('#st-save');

      kindSel.addEventListener('change', () => {
        const isUrl = kindSel.value === 'openapi_url';
        urlWrap.style.display = isUrl ? 'flex' : 'none';
        pathWrap.style.display = isUrl ? 'none' : 'flex';
        body.querySelectorAll('.st-tools input').forEach((cb) => {
          cb.checked = isUrl ? (cb.value === 'vacuum') : (cb.value !== 'vacuum');
        });
      });

      body.querySelector('#st-cancel').addEventListener('click', () => portal.close());
      saveBtn.addEventListener('click', async () => {
        const kind = kindSel.value;
        const name = body.querySelector('#st-name').value.trim();
        const url = body.querySelector('#st-url').value.trim();
        const path = body.querySelector('#st-path').value.trim();
        const tools = Array.from(body.querySelectorAll('.st-tools input:checked')).map((i) => i.value);
        errEl.className = 'st-err';
        if (!name) {
          errEl.textContent = 'Please enter a display name.';
          errEl.className = 'st-err show';
          return;
        }
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving…';
        try {
          const res = await this._apiGet({
            cmd: 'save_target',
            kind,
            name,
            url: kind === 'openapi_url' ? url : '',
            path: kind === 'ha_path' ? path : '',
            tools: tools.join(','),
          });
          if (!res || res.ok === false) throw new Error((res && res.error) || 'Could not save target');
          this._toast(`✅ Added target "${name}"`, 'success');
          portal.close();
          await this._fetchStatus(false);
        } catch (err) {
          errEl.textContent = String(err.message || err);
          errEl.className = 'st-err show';
        } finally {
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save Target';
        }
      });

      portal.bodyEl.replaceChildren(body);
      portal.open();
    }

    // Displays full finding metadata, code snippet, and inline file- or rule-scoped suppression controls.
    _openFindingModal(finding) {
      if (!window.HubModal || !finding) return;
      const sm = SEV_META[finding.severity] || SEV_META.info;
      const tm = TOOL_META[finding.scanner] || { label: finding.scanner || 'Scanner', icon: '🔍' };
      const loc = finding.file ? (finding.line ? `${finding.file}:${finding.line}` : finding.file) : '—';

      const portal = window.HubModal.getPortal('sec-finding', {
        title: `${tm.icon} ${finding.rule_id || 'Security Finding'}`,
        subtitle: `${tm.label} · ${sm.label} Severity`,
        maxWidth: '680px',
      });

      const body = document.createElement('div');
      body.innerHTML = `
        <style>
          .sf-wrap { display: flex; flex-direction: column; gap: 12px; font-family: var(--ht-font-body, system-ui, sans-serif); color: #f8fafc; }
          .sf-pills { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
          .sf-pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; }
          .sf-box { background: rgba(15, 23, 42, 0.8); border: 1px solid rgba(148, 163, 184, 0.22); border-radius: 12px; padding: 11px 13px; }
          .sf-lbl { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; margin-bottom: 5px; }
          .sf-loc { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: #7dd3fc; word-break: break-all; }
          .sf-msg { font-size: 13.5px; line-height: 1.5; color: #e2e8f0; white-space: pre-wrap; word-break: break-word; }
          .sf-code { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; line-height: 1.5; color: #fde68a; background: rgba(2, 6, 23, 0.9); border: 1px solid rgba(148, 163, 184, 0.18); border-radius: 10px; padding: 10px 12px; overflow-x: auto; white-space: pre-wrap; word-break: break-all; }
          .sf-in { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 9px; border: 1px solid rgba(148, 163, 184, 0.28); background: rgba(2, 6, 23, 0.8); color: #f8fafc; font-size: 12.5px; }
          .sf-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 2px; }
          .sf-btn { padding: 8px 13px; border-radius: 9px; font-size: 12.5px; font-weight: 700; cursor: pointer; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(30, 41, 59, 0.85); color: #f8fafc; }
          .sf-btn.warn { border-color: rgba(192, 132, 252, 0.45); color: #d8b4fe; }
        </style>
        <div class="sf-wrap">
          <div class="sf-pills">
            <span class="sf-pill" style="background:${sm.bg};border:1px solid ${sm.border};color:${sm.color};">${this._esc(sm.label)}</span>
            <span class="sf-pill" style="background:rgba(56,189,248,0.14);border:1px solid rgba(56,189,248,0.35);color:#7dd3fc;">${tm.icon} ${this._esc(tm.label)}</span>
            ${finding.is_new ? `<span class="sf-pill" style="background:rgba(244,63,94,0.18);border:1px solid rgba(251,113,133,0.5);color:#fda4af;">NEW vs prior scan</span>` : ''}
            ${finding.suppressed ? `<span class="sf-pill" style="background:rgba(168,85,247,0.18);border:1px solid rgba(192,132,252,0.5);color:#d8b4fe;">🙈 SUPPRESSED</span>` : ''}
          </div>
          <div class="sf-box">
            <div class="sf-lbl">Location</div>
            <div class="sf-loc">${this._esc(loc)}</div>
          </div>
          <div class="sf-box">
            <div class="sf-lbl">Message</div>
            <div class="sf-msg">${this._esc(finding.message || 'No description provided.')}</div>
          </div>
          ${finding.snippet ? `
            <div class="sf-box">
              <div class="sf-lbl">Code / Match Snippet</div>
              <pre class="sf-code">${this._esc(finding.snippet)}</pre>
            </div>
          ` : ''}
          ${finding.suppressed ? `
            <div class="sf-box" style="border-color:rgba(192,132,252,0.38);">
              <div class="sf-lbl" style="color:#d8b4fe;">Suppression Reason</div>
              <div class="sf-msg">${this._esc(finding.suppression_reason || 'Accepted false positive')}</div>
            </div>
          ` : `
            <div class="sf-box">
              <div class="sf-lbl">Ignore False Positive Going Forward (Optional Reason)</div>
              <input type="text" class="sf-in" id="sf-sup-reason" placeholder="e.g. Protocol-mandated hash / non-cryptographic cache key" />
              <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:8px;">
                ${finding.file ? `<button type="button" class="sf-btn warn" id="sf-sup-file">🙈 Ignore in This File</button>` : ''}
                ${finding.rule_id ? `<button type="button" class="sf-btn warn" id="sf-sup-rule">🙈 Ignore Rule (All Files)</button>` : ''}
              </div>
            </div>
          `}
          <div class="sf-actions">
            ${finding.suppressed && finding.suppression_id ? `<button type="button" class="sf-btn warn" id="sf-unsup">↩️ Restore Finding</button>` : ''}
            ${loc !== '—' ? `<button type="button" class="sf-btn" id="sf-copy-loc">📋 Copy Path</button>` : ''}
            ${finding.rule_id ? `<button type="button" class="sf-btn" id="sf-copy-rule">📋 Copy Rule ID</button>` : ''}
            <button type="button" class="sf-btn" id="sf-close">Close</button>
          </div>
        </div>
      `;

      const supFileBtn = body.querySelector('#sf-sup-file');
      if (supFileBtn) {
        supFileBtn.addEventListener('click', async () => {
          const reason = (body.querySelector('#sf-sup-reason') && body.querySelector('#sf-sup-reason').value || '').trim();
          const ok = await this._addSuppression({ source: 'scanner', rule_id: finding.rule_id, file: finding.file || '', reason });
          if (ok) portal.close();
        });
      }
      const supRuleBtn = body.querySelector('#sf-sup-rule');
      if (supRuleBtn) {
        supRuleBtn.addEventListener('click', async () => {
          const reason = (body.querySelector('#sf-sup-reason') && body.querySelector('#sf-sup-reason').value || '').trim();
          const ok = await this._addSuppression({ source: 'scanner', rule_id: finding.rule_id, file: '', reason });
          if (ok) portal.close();
        });
      }
      const unsupBtn = body.querySelector('#sf-unsup');
      if (unsupBtn) {
        unsupBtn.addEventListener('click', async () => {
          const ok = await this._deleteSuppression(finding.suppression_id);
          if (ok) portal.close();
        });
      }
      const copyLoc = body.querySelector('#sf-copy-loc');
      if (copyLoc) {
        copyLoc.addEventListener('click', () => { void this._copyText(loc, 'Copied path to clipboard'); });
      }
      const copyRule = body.querySelector('#sf-copy-rule');
      if (copyRule) {
        copyRule.addEventListener('click', () => { void this._copyText(finding.rule_id, 'Copied rule ID to clipboard'); });
      }
      body.querySelector('#sf-close').addEventListener('click', () => portal.close());
      portal.bodyEl.replaceChildren(body);
      portal.open();
    }

    // Multi-format export modal (Markdown fix prompt, SARIF 2.1.0, JSON) with scope toggle, preview, and curl snippet.
    async _openExportModal(jobId) {
      if (!window.HubModal || !jobId) return;
      const scans = (this._data && this._data.scans) || [];
      const meta = scans.find((s) => s.job_id === jobId) || (this._reportData && this._reportData.scan) || {};
      const hasFilters = this._hasActiveFindingFilters(jobId);
      let useFilters = hasFilters;
      let previewFormat = 'md';
      let currentContent = '';
      let currentFilename = '';

      const portal = window.HubModal.getPortal('sec-export', {
        title: `📤 Export Report — ${meta.target_name || jobId}`,
        maxWidth: '720px',
      });

      const body = document.createElement('div');
      body.innerHTML = `
        <style>
          .se-wrap { display: flex; flex-direction: column; gap: 13px; font-family: var(--ht-font-body, system-ui, sans-serif); color: #f8fafc; }
          .se-sub { font-size: 12.5px; color: #cbd5e1; line-height: 1.45; }
          .se-scope { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 9px 12px; border-radius: 12px; background: rgba(15, 23, 42, 0.72); border: 1px solid rgba(148, 163, 184, 0.22); font-size: 12.5px; }
          .se-scope label { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; font-weight: 700; }
          .se-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; }
          .se-card {
            display: flex; flex-direction: column; gap: 4px; text-align: left;
            padding: 12px 13px; border-radius: 13px; cursor: pointer;
            border: 1px solid rgba(148, 163, 184, 0.28); background: rgba(30, 41, 59, 0.78); color: #f8fafc;
            transition: border-color 0.14s ease, transform 0.1s ease;
          }
          .se-card:hover { border-color: var(--ht-accent, #38bdf8); transform: translateY(-1px); }
          .se-card.primary { background: var(--ht-accent-gradient, linear-gradient(135deg, #0ea5e9, #6366f1)); border-color: transparent; }
          .se-card-t { font-size: 13.5px; font-weight: 800; }
          .se-card-d { font-size: 11.5px; opacity: 0.85; line-height: 1.35; }
          .se-box { background: rgba(15, 23, 42, 0.82); border: 1px solid rgba(148, 163, 184, 0.22); border-radius: 12px; padding: 10px 12px; display: flex; flex-direction: column; gap: 7px; }
          .se-box-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
          .se-lbl { font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; }
          .se-cli {
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: #7dd3fc;
            background: rgba(2, 6, 23, 0.88); border: 1px solid rgba(148, 163, 184, 0.18); border-radius: 8px;
            padding: 8px 10px; overflow-x: auto; white-space: pre; margin: 0;
          }
          .se-preview {
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; line-height: 1.45; color: #e2e8f0;
            background: rgba(2, 6, 23, 0.88); border: 1px solid rgba(148, 163, 184, 0.18); border-radius: 8px;
            padding: 10px; max-height: 240px; overflow: auto; white-space: pre-wrap; word-break: break-word; margin: 0;
          }
          .se-btn { padding: 6px 11px; border-radius: 8px; font-size: 12px; font-weight: 700; cursor: pointer; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(30, 41, 59, 0.9); color: #f8fafc; }
          .se-btn.active { border-color: var(--ht-accent, #38bdf8); background: rgba(56, 189, 248, 0.2); }
          @media (max-width: 560px) { .se-grid { grid-template-columns: 1fr; } }
        </style>
        <div class="se-wrap">
          <div class="se-sub">
            Export this completed scan report to plug directly into your project, IDE (<strong>SARIF 2.1.0</strong>), or an AI coding assistant (<strong>Markdown Fix Prompt</strong>).
          </div>
          ${hasFilters ? `
            <div class="se-scope">
              <span style="color:#94a3b8;font-weight:700;">Scope:</span>
              <label><input type="radio" name="se-scope" value="filtered" checked /> Current Filtered View</label>
              <label><input type="radio" name="se-scope" value="all" /> Full Report (All Findings)</label>
            </div>
          ` : ''}
          <div class="se-grid">
            <button type="button" class="se-card primary" id="se-copy-prompt">
              <span class="se-card-t">🤖 Copy AI Fix Prompt</span>
              <span class="se-card-d">Ready-to-paste Markdown remediation plan grouped by file</span>
            </button>
            <button type="button" class="se-card" id="se-dl-md">
              <span class="se-card-t">📝 Download Markdown (.md)</span>
              <span class="se-card-d">Save as SECURITY_REPORT.md with fix checklist & snippets</span>
            </button>
            <button type="button" class="se-card" id="se-dl-sarif">
              <span class="se-card-t">🧩 Download SARIF 2.1.0 (.sarif)</span>
              <span class="se-card-d">Open inline in VS Code SARIF Viewer, JetBrains, or GitHub</span>
            </button>
            <button type="button" class="se-card" id="se-dl-json">
              <span class="se-card-t">📦 Download JSON (.json)</span>
              <span class="se-card-d">Structured normalized report (flat + findings_by_file)</span>
            </button>
          </div>

          <div class="se-box">
            <div class="se-box-head">
              <span class="se-lbl">💻 Pull Straight Into Project Folder (CLI)</span>
              <button type="button" class="se-btn" id="se-copy-cli">📋 Copy curl</button>
            </div>
            <pre class="se-cli" id="se-cli-code"></pre>
          </div>

          <div class="se-box">
            <div class="se-box-head">
              <span class="se-lbl" id="se-prev-lbl">Preview</span>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="se-btn active" data-prev-fmt="md">MD</button>
                <button type="button" class="se-btn" data-prev-fmt="sarif">SARIF</button>
                <button type="button" class="se-btn" data-prev-fmt="json">JSON</button>
                <button type="button" class="se-btn" id="se-copy-prev">📋 Copy</button>
              </div>
            </div>
            <pre class="se-preview" id="se-preview">⏳ Generating export…</pre>
          </div>
        </div>
      `;

      const cliEl = body.querySelector('#se-cli-code');
      const prevEl = body.querySelector('#se-preview');
      const prevLbl = body.querySelector('#se-prev-lbl');

      const updateCliSnippet = () => {
        const relUrl = this._buildExportUrl(jobId, previewFormat, useFilters, true);
        const absUrl = `${window.location.origin}${relUrl}`;
        const outFile = currentFilename || `security-report.${previewFormat}`;
        cliEl.textContent = `curl -s "${absUrl}" -o "${outFile}"`;
      };

      const loadPreview = async () => {
        prevEl.textContent = '⏳ Generating export…';
        try {
          const res = await this._apiGet(this._buildExportParams(jobId, previewFormat, useFilters, false));
          if (!res || res.ok === false) throw new Error((res && res.error) || 'Failed to build export');
          currentContent = String(res.content || '');
          currentFilename = String(res.filename || `report.${previewFormat}`);
          prevLbl.textContent = `Preview · ${currentFilename} (${res.count} finding${res.count === 1 ? '' : 's'})`;
          prevEl.textContent = currentContent.length > 18000
            ? `${currentContent.slice(0, 18000)}\n\n… (truncated in preview; Copy & Download include the full ${currentContent.length.toLocaleString()} chars)`
            : currentContent;
          updateCliSnippet();
        } catch (err) {
          prevEl.textContent = `❌ ${err.message || err}`;
        }
      };

      body.querySelectorAll('input[name="se-scope"]').forEach((r) => {
        r.addEventListener('change', () => {
          useFilters = r.value === 'filtered';
          void loadPreview();
        });
      });

      body.querySelectorAll('[data-prev-fmt]').forEach((btn) => {
        btn.addEventListener('click', () => {
          previewFormat = btn.getAttribute('data-prev-fmt') || 'md';
          body.querySelectorAll('[data-prev-fmt]').forEach((b) => b.classList.toggle('active', b === btn));
          void loadPreview();
        });
      });

      body.querySelector('#se-copy-prompt').addEventListener('click', () => { void this._copyFixPrompt(jobId, useFilters); });
      body.querySelector('#se-dl-md').addEventListener('click', () => this._downloadExport(jobId, 'md', useFilters));
      body.querySelector('#se-dl-sarif').addEventListener('click', () => this._downloadExport(jobId, 'sarif', useFilters));
      body.querySelector('#se-dl-json').addEventListener('click', () => this._downloadExport(jobId, 'json', useFilters));
      body.querySelector('#se-copy-cli').addEventListener('click', () => { void this._copyText(cliEl.textContent, 'Copied curl command'); });
      body.querySelector('#se-copy-prev').addEventListener('click', () => { void this._copyText(currentContent, `Copied ${previewFormat.toUpperCase()} report`); });

      portal.bodyEl.replaceChildren(body);
      portal.open();
      updateCliSnippet();
      void loadPreview();
    }

    // === Shadow DOM Shell & Tab Renderers ===

    // Injects shared HubUI tokens + dashboard styles and the root mount container once.
    _renderSkeleton() {
      this.shadowRoot.innerHTML = `
        <style>
          ${window.HubUI ? window.HubUI.BASE_CSS : ''}
          .shell {
            width: 100%;
            max-width: 1460px;
            margin: 0 auto;
            padding: 14px 16px 88px;
            display: flex;
            flex-direction: column;
            gap: 14px;
          }
          /* Header & SonarQube Status Row */
          .hero-row {
            display: grid;
            grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
            gap: 12px;
          }
          .hero {
            background: var(--ht-card-bg, rgba(15, 23, 42, 0.78));
            border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.22));
            border-radius: 20px;
            padding: 16px 18px;
            backdrop-filter: blur(16px);
            -webkit-backdrop-filter: blur(16px);
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            box-shadow: 0 12px 32px rgba(0, 0, 0, 0.34);
          }
          .hero-left { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
          .hero-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
          .hero-title {
            margin: 0;
            font-size: 21px;
            font-weight: 800;
            letter-spacing: -0.02em;
            color: var(--ht-title-color, #f8fafc);
            display: flex;
            align-items: center;
            gap: 8px;
          }
          .hero-sub {
            font-size: 12.5px;
            color: #94a3b8;
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 8px;
          }
          .status-pill {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 4px 10px;
            border-radius: 999px;
            font-size: 11.5px;
            font-weight: 700;
            border: 1px solid rgba(148, 163, 184, 0.3);
            background: rgba(30, 41, 59, 0.75);
          }
          .status-pill.online { color: #6ee7b7; border-color: rgba(52, 211, 153, 0.45); background: rgba(16, 185, 129, 0.14); }
          .status-pill.warn { color: #fde68a; border-color: rgba(251, 191, 36, 0.48); background: rgba(245, 158, 11, 0.15); }
          .status-pill.offline { color: #fca5a5; border-color: rgba(248, 113, 113, 0.48); background: rgba(239, 68, 68, 0.15); }
          .tool-chip-sm {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 2px 8px;
            border-radius: 999px;
            font-size: 11px;
            font-weight: 700;
            background: rgba(56, 189, 248, 0.12);
            border: 1px solid rgba(56, 189, 248, 0.28);
            color: #bae6fd;
          }
          .hero-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
          .btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 6px;
            padding: 8px 13px;
            border-radius: 11px;
            font-size: 12.5px;
            font-weight: 700;
            cursor: pointer;
            border: 1px solid rgba(148, 163, 184, 0.28);
            background: rgba(30, 41, 59, 0.8);
            color: #f8fafc;
            transition: transform 0.12s ease, border-color 0.15s ease, background 0.15s ease;
          }
          .btn:hover:not(:disabled) { border-color: var(--ht-accent, #38bdf8); transform: translateY(-1px); }
          .btn:disabled { opacity: 0.52; cursor: not-allowed; }
          .btn.primary {
            background: var(--ht-accent-gradient, linear-gradient(135deg, #0ea5e9, #6366f1));
            border-color: transparent;
            color: #ffffff;
            box-shadow: 0 6px 18px var(--ht-accent-glow, rgba(14, 165, 233, 0.28));
          }
          .btn.danger {
            background: rgba(239, 68, 68, 0.14);
            border-color: rgba(248, 113, 113, 0.4);
            color: #fca5a5;
          }
          .btn.sm { padding: 6px 10px; font-size: 12px; border-radius: 9px; }

          /* Alert Callout */
          .callout {
            border-radius: 15px;
            padding: 12px 15px;
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            font-size: 13px;
            line-height: 1.45;
          }
          .callout.warn { background: rgba(245, 158, 11, 0.14); border: 1px solid rgba(251, 191, 36, 0.42); color: #fef3c7; }
          .callout.err { background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(248, 113, 113, 0.45); color: #fee2e2; }
          .callout.live { background: rgba(14, 165, 233, 0.15); border: 1px solid rgba(56, 189, 248, 0.45); color: #e0f2fe; }

          /* KPI Scope Header & Grid */
          .kpi-section { display: flex; flex-direction: column; gap: 8px; }
          .kpi-bar {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
          }
          .kpi-context {
            font-size: 12px;
            font-weight: 600;
            color: #94a3b8;
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 6px;
          }
          .kpi-context strong { color: var(--ht-title-color, #f8fafc); }
          .scope-seg {
            display: inline-flex;
            gap: 3px;
            padding: 3px;
            border-radius: 11px;
            background: rgba(15, 23, 42, 0.72);
            border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.22));
          }
          .scope-btn {
            border: 0;
            background: transparent;
            color: #cbd5e1;
            font-size: 11.5px;
            font-weight: 700;
            padding: 5px 11px;
            border-radius: 8px;
            cursor: pointer;
            transition: background 0.14s ease, color 0.14s ease;
          }
          .scope-btn.active {
            background: var(--ht-accent-gradient, linear-gradient(135deg, #0ea5e9, #6366f1));
            color: #ffffff;
          }
          .kpi-grid {
            display: grid;
            grid-template-columns: repeat(5, minmax(0, 1fr));
            gap: 10px;
          }
          .kpi {
            background: var(--ht-card-bg, rgba(15, 23, 42, 0.72));
            border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.2));
            border-radius: 16px;
            padding: 12px 14px;
            display: flex;
            flex-direction: column;
            gap: 4px;
            backdrop-filter: blur(12px);
            transition: border-color 0.14s ease, transform 0.12s ease;
          }
          .kpi.clickable { cursor: pointer; }
          .kpi.clickable:hover { border-color: var(--ht-accent, #38bdf8); transform: translateY(-1px); }
          .kpi-lbl { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; }
          .kpi-val { font-size: 23px; font-weight: 800; letter-spacing: -0.02em; color: #f8fafc; line-height: 1.15; }
          .kpi-val.sm-val { font-size: 15.5px; line-height: 1.25; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding: 3px 0; }
          .kpi-sub { font-size: 11.5px; color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

          /* Nav Tabs */
          .tabs {
            display: flex;
            gap: 8px;
            background: rgba(15, 23, 42, 0.68);
            border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.2));
            border-radius: 15px;
            padding: 5px;
            width: fit-content;
            max-width: 100%;
            overflow-x: auto;
          }
          .tab-btn {
            border: 0;
            background: transparent;
            color: #cbd5e1;
            font-size: 13px;
            font-weight: 700;
            padding: 8px 15px;
            border-radius: 11px;
            cursor: pointer;
            white-space: nowrap;
            display: inline-flex;
            align-items: center;
            gap: 7px;
            transition: background 0.15s ease, color 0.15s ease;
          }
          .tab-btn.active {
            background: var(--ht-accent-gradient, linear-gradient(135deg, #0ea5e9, #6366f1));
            color: #ffffff;
            box-shadow: 0 4px 14px var(--ht-accent-glow, rgba(14, 165, 233, 0.28));
          }
          .tab-badge {
            padding: 1px 7px;
            border-radius: 999px;
            font-size: 11px;
            background: rgba(15, 23, 42, 0.45);
          }

          /* Section Headers & Cards */
          .sec-hdr {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            margin: 4px 0 8px;
          }
          .sec-title {
            margin: 0;
            font-size: 14.5px;
            font-weight: 800;
            letter-spacing: 0.01em;
            color: var(--ht-title-color, #f8fafc);
          }
          .sec-sub { font-size: 12px; color: #94a3b8; }

          .target-grid {
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(305px, 1fr));
            gap: 12px;
          }
          .card {
            background: var(--ht-card-bg, rgba(15, 23, 42, 0.76));
            border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.2));
            border-radius: 18px;
            padding: 15px;
            display: flex;
            flex-direction: column;
            gap: 11px;
            backdrop-filter: blur(12px);
            box-shadow: 0 8px 24px rgba(0, 0, 0, 0.24);
          }
          .card-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
          .card-name { font-size: 15px; font-weight: 800; color: #f8fafc; display: flex; align-items: center; gap: 7px; }
          .card-desc { font-size: 12px; color: #94a3b8; line-height: 1.4; margin-top: 2px; word-break: break-word; }

          .tool-row { display: flex; flex-wrap: wrap; gap: 6px; }
          .tool-toggle {
            display: inline-flex;
            align-items: center;
            gap: 5px;
            padding: 5px 10px;
            border-radius: 999px;
            font-size: 11.5px;
            font-weight: 700;
            cursor: pointer;
            border: 1px solid rgba(148, 163, 184, 0.25);
            background: rgba(15, 23, 42, 0.65);
            color: #94a3b8;
            transition: all 0.14s ease;
          }
          .tool-toggle.on {
            border-color: var(--ht-accent, #38bdf8);
            background: rgba(56, 189, 248, 0.18);
            color: #e0f2fe;
          }

          .sev-strip { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
          .sev-pill {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 2px 8px;
            border-radius: 999px;
            font-size: 11px;
            font-weight: 800;
          }
          .clean-pill {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 2px 9px;
            border-radius: 999px;
            font-size: 11px;
            font-weight: 800;
            background: rgba(16, 185, 129, 0.16);
            border: 1px solid rgba(52, 211, 153, 0.45);
            color: #6ee7b7;
          }
          .card-foot {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
            margin-top: auto;
            padding-top: 6px;
            border-top: 1px solid rgba(148, 163, 184, 0.12);
          }

          /* Upload Dropzone */
          .upload-card {
            display: grid;
            grid-template-columns: minmax(220px, 1.2fr) minmax(240px, 1fr);
            gap: 14px;
            align-items: center;
          }
          .dropzone {
            border: 2px dashed rgba(148, 163, 184, 0.36);
            border-radius: 15px;
            padding: 20px 16px;
            text-align: center;
            background: rgba(15, 23, 42, 0.52);
            cursor: pointer;
            transition: border-color 0.15s ease, background 0.15s ease;
          }
          .dropzone.drag {
            border-color: var(--ht-accent, #38bdf8);
            background: rgba(56, 189, 248, 0.12);
          }
          .dz-icon { font-size: 26px; margin-bottom: 6px; }
          .dz-title { font-size: 13.5px; font-weight: 700; color: #f8fafc; }
          .dz-sub { font-size: 11.5px; color: #94a3b8; margin-top: 4px; }
          .upload-controls { display: flex; flex-direction: column; gap: 10px; }
          .text-in {
            width: 100%;
            padding: 9px 12px;
            border-radius: 10px;
            border: 1px solid rgba(148, 163, 184, 0.28);
            background: rgba(15, 23, 42, 0.8);
            color: #f8fafc;
            font-size: 13px;
          }
          .text-in:focus { outline: none; border-color: var(--ht-accent, #38bdf8); }

          /* History & Filters */
          .filter-bar {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 8px;
          }
          .filter-bar .text-in { flex: 1 1 200px; max-width: 340px; }
          .chip {
            padding: 6px 11px;
            border-radius: 999px;
            border: 1px solid rgba(148, 163, 184, 0.26);
            background: rgba(15, 23, 42, 0.72);
            color: #cbd5e1;
            font-size: 12px;
            font-weight: 700;
            cursor: pointer;
          }
          .chip.active {
            border-color: var(--ht-accent, #38bdf8);
            background: rgba(56, 189, 248, 0.2);
            color: #ffffff;
          }

          .hist-list { display: flex; flex-direction: column; gap: 9px; }
          .hist-row {
            background: var(--ht-card-bg, rgba(15, 23, 42, 0.74));
            border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.2));
            border-radius: 15px;
            padding: 12px 14px;
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            cursor: pointer;
            transition: border-color 0.14s ease, transform 0.12s ease;
          }
          .hist-row:hover { border-color: var(--ht-accent, #38bdf8); transform: translateY(-1px); }
          .hist-main { display: flex; flex-direction: column; gap: 5px; min-width: 0; flex: 1 1 240px; }
          .hist-top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
          .hist-name { font-size: 14.5px; font-weight: 800; color: #f8fafc; }
          .hist-meta { font-size: 11.5px; color: #94a3b8; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
          .hist-right { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }

          .st-badge {
            padding: 3px 9px;
            border-radius: 999px;
            font-size: 11px;
            font-weight: 800;
            text-transform: uppercase;
            letter-spacing: 0.04em;
          }
          .st-completed { background: rgba(16, 185, 129, 0.16); border: 1px solid rgba(52, 211, 153, 0.45); color: #6ee7b7; }
          .st-running, .st-queued, .st-pending { background: rgba(56, 189, 248, 0.16); border: 1px solid rgba(56, 189, 248, 0.48); color: #7dd3fc; }
          .st-failed { background: rgba(239, 68, 68, 0.16); border: 1px solid rgba(248, 113, 113, 0.48); color: #fca5a5; }

          /* Report Inspector */
          .report-bar {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
          }
          .scan-select {
            flex: 1 1 260px;
            max-width: 480px;
            padding: 9px 12px;
            border-radius: 11px;
            border: 1px solid rgba(148, 163, 184, 0.3);
            background: rgba(15, 23, 42, 0.85);
            color: #f8fafc;
            font-size: 13px;
            font-weight: 600;
          }
          .diff-pill {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 4px 10px;
            border-radius: 999px;
            font-size: 11.5px;
            font-weight: 700;
            background: rgba(30, 41, 59, 0.85);
            border: 1px solid rgba(148, 163, 184, 0.25);
          }

          .finding-list { display: flex; flex-direction: column; gap: 9px; }
          .finding-card {
            background: var(--ht-card-bg, rgba(15, 23, 42, 0.78));
            border: 1px solid rgba(148, 163, 184, 0.2);
            border-left-width: 4px;
            border-radius: 14px;
            padding: 12px 14px;
            display: flex;
            flex-direction: column;
            gap: 7px;
            cursor: pointer;
            transition: border-color 0.14s ease, transform 0.1s ease;
          }
          .finding-card:hover { transform: translateY(-1px); border-color: var(--ht-accent, #38bdf8); }
          .f-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
          .f-badges { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
          .f-rule { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; font-weight: 700; color: #e2e8f0; word-break: break-all; }
          .f-loc { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #7dd3fc; word-break: break-all; }
          .f-msg { font-size: 13px; color: #cbd5e1; line-height: 1.45; word-break: break-word; }
          .f-snip {
            font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
            font-size: 11.5px;
            color: #fde68a;
            background: rgba(2, 6, 23, 0.78);
            border: 1px solid rgba(148, 163, 184, 0.15);
            border-radius: 8px;
            padding: 7px 10px;
            overflow-x: auto;
            white-space: pre-wrap;
            word-break: break-all;
            margin: 0;
          }

          .empty {
            text-align: center;
            padding: 36px 20px;
            background: rgba(15, 23, 42, 0.55);
            border: 1px dashed rgba(148, 163, 184, 0.26);
            border-radius: 16px;
            color: #94a3b8;
            font-size: 13.5px;
          }

          a.btn { text-decoration: none; }
          /* SonarQube Code Quality & Quality Gate */
          .gate-badge {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 5px 12px;
            border-radius: 999px;
            font-size: 12px;
            font-weight: 800;
            letter-spacing: 0.04em;
            text-transform: uppercase;
          }
          .gate-pass { background: rgba(16, 185, 129, 0.18); border: 1px solid rgba(52, 211, 153, 0.5); color: #6ee7b7; }
          .gate-fail { background: rgba(239, 68, 68, 0.18); border: 1px solid rgba(248, 113, 113, 0.55); color: #fca5a5; }
          .gate-warn { background: rgba(245, 158, 11, 0.18); border: 1px solid rgba(251, 191, 36, 0.5); color: #fde68a; }
          .gate-none { background: rgba(148, 163, 184, 0.14); border: 1px solid rgba(148, 163, 184, 0.35); color: #cbd5e1; }
          .grade-chip {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            min-width: 24px;
            height: 22px;
            padding: 0 7px;
            border-radius: 7px;
            font-size: 11.5px;
            font-weight: 800;
          }
          .grade-A { background: rgba(16, 185, 129, 0.2); border: 1px solid rgba(52, 211, 153, 0.48); color: #6ee7b7; }
          .grade-B { background: rgba(132, 204, 22, 0.2); border: 1px solid rgba(163, 230, 53, 0.45); color: #bef264; }
          .grade-C { background: rgba(234, 179, 8, 0.2); border: 1px solid rgba(250, 204, 21, 0.45); color: #fde047; }
          .grade-D { background: rgba(249, 115, 22, 0.2); border: 1px solid rgba(251, 146, 60, 0.5); color: #fdba74; }
          .grade-E { background: rgba(239, 68, 68, 0.2); border: 1px solid rgba(248, 113, 113, 0.55); color: #fca5a5; }
          .sq-kpi-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
            gap: 10px;
          }
          .sq-cond-list { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
          .sq-cond {
            font-size: 11.5px;
            font-weight: 700;
            padding: 3px 9px;
            border-radius: 8px;
            background: rgba(239, 68, 68, 0.14);
            border: 1px solid rgba(248, 113, 113, 0.4);
            color: #fecaca;
          }
          .sq-table-wrap {
            width: 100%;
            overflow-x: auto;
            border-radius: 15px;
            border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.2));
            background: var(--ht-card-bg, rgba(15, 23, 42, 0.76));
          }
          .sq-table {
            width: 100%;
            border-collapse: collapse;
            font-size: 12.5px;
            text-align: left;
          }
          .sq-table th {
            padding: 10px 12px;
            font-size: 11px;
            font-weight: 800;
            text-transform: uppercase;
            letter-spacing: 0.05em;
            color: #94a3b8;
            background: rgba(15, 23, 42, 0.68);
            border-bottom: 1px solid rgba(148, 163, 184, 0.18);
            white-space: nowrap;
          }
          .sq-table td {
            padding: 10px 12px;
            border-bottom: 1px solid rgba(148, 163, 184, 0.12);
            vertical-align: top;
            color: #e2e8f0;
          }
          .sq-table tbody tr { cursor: pointer; transition: background 0.12s ease; }
          .sq-table tbody tr:hover { background: rgba(56, 189, 248, 0.09); }
          .sq-table tbody tr:last-child td { border-bottom: 0; }
          .sq-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.8px; word-break: break-all; }
          .sq-mobile-issues { display: none; flex-direction: column; gap: 9px; }

          /* Unit Test Results & Coverage */
          .cov-cell { display: flex; align-items: center; gap: 8px; min-width: 120px; }
          .cov-bar {
            flex: 1;
            height: 7px;
            border-radius: 999px;
            background: rgba(148, 163, 184, 0.18);
            overflow: hidden;
            min-width: 60px;
          }
          .cov-fill { height: 100%; border-radius: 999px; transition: width 0.2s ease; }
          .test-hist-strip {
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
          }
          .test-hist-pill {
            display: inline-flex;
            align-items: center;
            gap: 7px;
            padding: 6px 11px;
            border-radius: 10px;
            font-size: 11.5px;
            font-weight: 700;
            background: var(--ht-card-bg, rgba(15, 23, 42, 0.72));
            border: 1px solid rgba(148, 163, 184, 0.22);
            color: #e2e8f0;
          }
          .test-pre-hint {
            font-size: 11.5px;
            color: #7dd3fc;
            background: rgba(56, 189, 248, 0.1);
            border: 1px solid rgba(56, 189, 248, 0.26);
            border-radius: 8px;
            padding: 5px 9px;
          }
          .runner-warn-hint {
            font-size: 11.5px;
            color: #fde68a;
            background: rgba(245, 158, 11, 0.12);
            border: 1px solid rgba(251, 191, 36, 0.34);
            border-radius: 8px;
            padding: 5px 9px;
          }

          /* Responsive Mobile (<= 680px) */
          @media (max-width: 1080px) {
            .hero-row { grid-template-columns: 1fr; }
            .sq-kpi-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
          }
          @media (max-width: 960px) {
            .kpi-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
            .upload-card { grid-template-columns: 1fr; }
          }
          @media (max-width: 680px) {
            .shell { padding: 10px 10px 84px; gap: 11px; }
            .hero { padding: 13px 14px; border-radius: 16px; }
            .hero-title { font-size: 18px; }
            .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
            .sq-kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
            .kpi { padding: 10px 11px; }
            .kpi-val { font-size: 19px; }
            .target-grid { grid-template-columns: 1fr; }
            .tabs { width: 100%; }
            .tab-btn { flex: 1; justify-content: center; padding: 8px 10px; font-size: 12px; }
            .sq-table-wrap { display: none; }
            .sq-mobile-issues { display: flex; }
          }
        </style>
        <div class="shell" id="sec-root"></div>
      `;
    }

    _renderSeverityChips(counts, clickable = false) {
      const c = counts || {};
      const total = Number(c.total || 0);
      if (!clickable && total === 0) {
        return `<span class="clean-pill">✅ Clean (0)</span>`;
      }
      const parts = [];
      for (const sev of SEVERITIES) {
        const n = Number(c[sev] || 0);
        if (!clickable && n <= 0) continue;
        const m = SEV_META[sev];
        const activeStyle = clickable && this._findingSev === sev ? `box-shadow:0 0 0 2px ${m.color};` : '';
        const tag = clickable ? 'button' : 'span';
        const attr = clickable ? `type="button" data-sev-filter="${sev}"` : '';
        parts.push(
          `<${tag} ${attr} class="sev-pill" style="background:${m.bg};border:1px solid ${m.border};color:${m.color};${clickable ? 'cursor:pointer;' : ''}${activeStyle}">${m.short}: ${n}</${tag}>`
        );
      }
      return parts.join('');
    }

    _renderTargetCard(target) {
      const selected = this._getToolsForTarget(target);
      const isBusy = this._busyTargetId === target.id;
      const scannerReady = Boolean(this._data && this._data.scanner && this._data.scanner.online && this._data.scanner.api_key_configured);
      const sonarRunner = (this._data && this._data.sonarqube && this._data.sonarqube.runner)
        || (this._sonarData && this._sonarData.runner)
        || {};
      const sonarRunnerReady = Boolean(sonarRunner.online);
      const isCodeTarget = target.kind !== 'openapi_url';
      const hasSecSelected = Array.from(selected).some((t) => t !== 'sonarqube');
      const hasSonarSelected = selected.has('sonarqube');
      const canRun = (hasSecSelected && scannerReady) || (hasSonarSelected && sonarRunnerReady);
      const runnerOfflineNote = hasSonarSelected && !sonarRunnerReady
        ? (sonarRunner.error || 'SonarQube runner offline — check SONARQUBE_RUNNER_URL in ⚙️ Config')
        : '';
      const last = target.last_scan;

      const toolKeys = isCodeTarget ? Object.keys(ALL_TOOL_META) : Object.keys(TOOL_META);
      const toolsHtml = toolKeys.map((tKey) => {
        const tm = ALL_TOOL_META[tKey];
        const isOn = selected.has(tKey);
        const titleNote = (tKey === 'sonarqube' && !sonarRunnerReady)
          ? `${tm.desc} — install scripts/install_sonar_runner.sh on your SonarQube host`
          : tm.desc;
        return `<button type="button" class="tool-toggle ${isOn ? 'on' : ''}" data-toggle-tool="${this._esc(target.id)}" data-tool="${tKey}" title="${this._esc(titleNote)}">${tm.icon} ${tm.label}</button>`;
      }).join('');

      let lastHtml = `<span style="font-size:11.5px;color:#64748b;">Never scanned</span>`;
      if (last) {
        if (this._isActiveStatus(last.status)) {
          lastHtml = `<span class="st-badge st-${this._esc(last.status)}">⏳ ${this._esc(last.status)}</span>`;
        } else if (last.status === 'failed') {
          lastHtml = `<span class="st-badge st-failed">Failed · ${this._esc(this._fmtRelTime(last.created_at))}</span>`;
        } else {
          lastHtml = `<div class="sev-strip">${this._renderSeverityChips(last.counts, false)}<span style="font-size:11px;color:#94a3b8;">${this._esc(this._fmtRelTime(last.completed_at || last.created_at))}</span></div>`;
        }
      }

      const preSonarTests = Boolean(
        hasSonarSelected
        && (target.id === 'ha_home_hub' || target.id === 'ha_full')
        && this._data && this._data.test_results && this._data.test_results.runner_available
      );

      return `
        <div class="card">
          <div class="card-top">
            <div style="min-width:0;">
              <div class="card-name"><span>${this._esc(target.icon || '🛡️')}</span><span>${this._esc(target.name)}</span></div>
              <div class="card-desc">${this._esc(target.description || '')}</div>
            </div>
            ${!target.builtin ? `<button type="button" class="btn sm danger" data-del-target="${this._esc(target.id)}" data-del-name="${this._esc(target.name)}" title="Remove custom target">✕</button>` : ''}
          </div>
          <div class="tool-row">${toolsHtml}</div>
          ${runnerOfflineNote ? `<div class="runner-warn-hint">⚠️ SonarQube runner offline: ${this._esc(runnerOfflineNote)}</div>` : ''}
          ${preSonarTests ? `<div class="test-pre-hint">🧪 Auto-runs unit tests & attaches <code>coverage.xml</code> prior to SonarQube</div>` : ''}
          <div>${lastHtml}</div>
          <div class="card-foot">
            ${last && last.job_id ? `<button type="button" class="btn sm" data-open-report="${this._esc(last.job_id)}">📊 Report</button>` : `<span></span>`}
            <button type="button" class="btn sm primary" data-run-target="${this._esc(target.id)}" ${(!canRun || Boolean(this._busyTargetId)) ? 'disabled' : ''} title="${this._esc(!canRun && runnerOfflineNote ? runnerOfflineNote : '')}">
              ${isBusy ? (preSonarTests ? '⏳ Running tests…' : '⏳ Packaging…') : '▶ Scan Now'}
            </button>
          </div>
        </div>
      `;
    }

    _renderLaunchTab() {
      const targets = (this._data && this._data.targets) || [];
      const haTargets = targets.filter((t) => t.kind !== 'openapi_url');
      const otherTargets = targets.filter((t) => t.kind === 'openapi_url');
      const scannerReady = Boolean(this._data && this._data.scanner && this._data.scanner.online && this._data.scanner.api_key_configured);
      const sonarRunner = (this._data && this._data.sonarqube && this._data.sonarqube.runner)
        || (this._sonarData && this._sonarData.runner)
        || {};
      const sonarRunnerReady = Boolean(sonarRunner.online);
      const uploadHasSec = Array.from(this._uploadTools).some((t) => t !== 'sonarqube');
      const uploadHasSonar = this._uploadTools.has('sonarqube');
      const canUploadScan = (uploadHasSec && scannerReady) || (uploadHasSonar && sonarRunnerReady);
      const uploadRunnerNote = uploadHasSonar && !sonarRunnerReady
        ? (sonarRunner.error || 'SonarQube runner offline — check SONARQUBE_RUNNER_URL in ⚙️ Config')
        : '';

      const uploadToolsHtml = Object.keys(ALL_TOOL_META).map((tKey) => {
        const tm = ALL_TOOL_META[tKey];
        const isOn = this._uploadTools.has(tKey);
        return `<button type="button" class="tool-toggle ${isOn ? 'on' : ''}" data-upload-tool="${tKey}" title="${this._esc(tm.desc)}">${tm.icon} ${tm.label}</button>`;
      }).join('');

      return `
        <div>
          <div class="sec-hdr">
            <h3 class="sec-title">🏠 Home Assistant Targets</h3>
            <span class="sec-sub">Packaged in memory (excludes secrets.yaml & .db)</span>
          </div>
          <div class="target-grid">
            ${haTargets.map((t) => this._renderTargetCard(t)).join('')}
          </div>
        </div>

        <div>
          <div class="sec-hdr">
            <h3 class="sec-title">🌐 Other LAN Services & OpenAPI Specs</h3>
            <button type="button" class="btn sm" data-action="add-target">+ Add Custom Target</button>
          </div>
          <div class="target-grid">
            ${otherTargets.map((t) => this._renderTargetCard(t)).join('')}
          </div>
        </div>

        <div>
          <div class="sec-hdr">
            <h3 class="sec-title">📦 Scan Any External Project or Spec</h3>
            <span class="sec-sub">Upload a .zip codebase archive or .json/.yaml OpenAPI file (max 25 MB)</span>
          </div>
          <div class="card upload-card">
            <div class="dropzone ${this._dragActive ? 'drag' : ''}" id="sec-dropzone">
              <input type="file" id="sec-file-input" accept=".zip,.json,.yaml,.yml" style="display:none;" />
              <div class="dz-icon">${this._uploadFile ? '✅' : '📁'}</div>
              <div class="dz-title">${this._uploadFile ? this._esc(this._uploadFile.name) : 'Drop .zip archive or OpenAPI spec here'}</div>
              <div class="dz-sub">${this._uploadFile ? `${this._fmtBytes(this._uploadFile.size)} · Click to choose another file` : 'Or tap to browse files from this device'}</div>
            </div>
            <div class="upload-controls">
              <input type="text" class="text-in" id="sec-upload-name" value="${this._esc(this._uploadTargetName)}" placeholder="Target name (e.g., my-app-api)" />
              <div class="tool-row">${uploadToolsHtml}</div>
              ${uploadRunnerNote ? `<div class="runner-warn-hint">⚠️ SonarQube runner offline: ${this._esc(uploadRunnerNote)}</div>` : ''}
              <div style="display:flex;justify-content:flex-end;gap:8px;">
                ${this._uploadFile ? `<button type="button" class="btn sm" data-action="clear-upload">Clear</button>` : ''}
                <button type="button" class="btn primary" data-action="submit-upload" ${(!canUploadScan || !this._uploadFile || this._uploadBusy) ? 'disabled' : ''}>
                  ${this._uploadBusy ? '⏳ Uploading…' : '⬆ Upload & Scan'}
                </button>
              </div>
            </div>
          </div>
        </div>
      `;
    }

    _openSonarJobLogModal(job) {
      if (!window.HubModal || !job) return;
      const portal = window.HubModal.getPortal('sec-finding', {
        title: `🧬 SonarQube Run — ${job.project_name || job.project_key || job.job_id}`,
        maxWidth: '700px',
      });
      const body = document.createElement('div');
      body.innerHTML = `
        <style>
          .sjl-wrap { display: flex; flex-direction: column; gap: 12px; font-family: var(--ht-font-body, system-ui, sans-serif); color: #f8fafc; }
          .sjl-meta { font-size: 12.5px; color: #cbd5e1; display: flex; flex-wrap: wrap; gap: 10px; }
          .sjl-pre { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; line-height: 1.45; color: #e2e8f0; background: rgba(2, 6, 23, 0.9); border: 1px solid rgba(148, 163, 184, 0.2); border-radius: 10px; padding: 10px 12px; max-height: 360px; overflow: auto; white-space: pre-wrap; word-break: break-word; }
          .sjl-err { padding: 9px 12px; border-radius: 10px; background: rgba(239, 68, 68, 0.16); border: 1px solid rgba(248, 113, 113, 0.45); color: #fecaca; font-size: 12.5px; }
          .sjl-actions { display: flex; justify-content: flex-end; gap: 8px; }
          .sjl-btn { padding: 8px 13px; border-radius: 9px; font-size: 12.5px; font-weight: 700; cursor: pointer; border: 1px solid rgba(148, 163, 184, 0.3); background: rgba(30, 41, 59, 0.85); color: #f8fafc; }
        </style>
        <div class="sjl-wrap">
          <div class="sjl-meta">
            <span><strong>Job:</strong> <code>${this._esc(job.job_id || '')}</code></span>
            <span><strong>Status:</strong> ${this._esc(job.status || '')}</span>
            ${job.duration_sec != null ? `<span><strong>Duration:</strong> ${this._esc(this._fmtDuration(job.duration_sec))}</span>` : ''}
          </div>
          ${job.error ? `<div class="sjl-err">${this._esc(job.error)}</div>` : ''}
          <pre class="sjl-pre">${this._esc(job.log_tail || 'No scanner log output yet.')}</pre>
          <div class="sjl-actions">
            <button type="button" class="sjl-btn" id="sjl-close">Close</button>
          </div>
        </div>
      `;
      body.querySelector('#sjl-close').addEventListener('click', () => portal.close());
      portal.bodyEl.replaceChildren(body);
      portal.open();
    }

    // Merges sec-scanner jobs and SonarQube runner jobs into a single newest-first timeline.
    _getCombinedHistory() {
      const scans = Array.isArray(this._data && this._data.scans) ? this._data.scans : [];
      const sqJobs = Array.isArray(this._data && this._data.sonarqube && this._data.sonarqube.runner_jobs)
        ? this._data.sonarqube.runner_jobs
        : (Array.isArray(this._sonarData && this._sonarData.runner_jobs) ? this._sonarData.runner_jobs : []);

      const items = scans.map((s) => ({ ...s, _source: 'sec_scanner' }));
      for (const j of sqJobs) {
        if (!j || !j.job_id) continue;
        items.push({
          _source: 'sonarqube',
          job_id: j.job_id,
          target_name: j.project_name || j.project_key || 'SonarQube',
          project_key: j.project_key || '',
          status: String(j.status || 'unknown').toLowerCase(),
          tools: ['sonarqube'],
          created_at: j.created_at || j.started_at || '',
          started_at: j.started_at || '',
          completed_at: j.completed_at || '',
          duration_sec: j.duration_sec,
          quality_gate_failed: Boolean(j.quality_gate_failed),
          error: j.error || '',
          log_tail: j.log_tail || '',
        });
      }
      items.sort((a, b) => {
        const ta = new Date(a.created_at || a.completed_at || 0).getTime() || 0;
        const tb = new Date(b.created_at || b.completed_at || 0).getTime() || 0;
        if (tb !== ta) return tb - ta;
        return String(b.job_id || '').localeCompare(String(a.job_id || ''));
      });
      return items;
    }

    _renderHistoryTab() {
      const allItems = this._getCombinedHistory();
      const q = this._historyQuery.trim().toLowerCase();
      const filtered = allItems.filter((s) => {
        if (this._historyStatus !== 'all') {
          if (this._historyStatus === 'running') {
            if (!this._isActiveStatus(s.status)) return false;
          } else if (String(s.status || '').toLowerCase() !== this._historyStatus) {
            return false;
          }
        }
        if (q) {
          const hay = `${s.target_name} ${s.project_key || ''} ${s.job_id} ${(s.tools || []).join(' ')} ${s.status}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      this._renderedHistoryItems = filtered;

      return `
        <div class="filter-bar">
          <input type="search" class="text-in" id="sec-hist-search" value="${this._esc(this._historyQuery)}" placeholder="Search target, tool, or job ID…" />
          ${['all', 'completed', 'running', 'failed'].map((st) => `
            <button type="button" class="chip ${this._historyStatus === st ? 'active' : ''}" data-hist-status="${st}">
              ${st === 'all' ? 'All' : st.charAt(0).toUpperCase() + st.slice(1)}
            </button>
          `).join('')}
        </div>

        ${filtered.length === 0 ? `
          <div class="empty">
            ${allItems.length === 0 ? 'No scans recorded yet. Launch a scan from the Scan & Targets tab!' : 'No scans match your current filter.'}
          </div>
        ` : `
          <div class="hist-list">
            ${filtered.map((s, idx) => {
              const isSonar = s._source === 'sonarqube';
              const stClass = this._isActiveStatus(s.status) ? 'st-running' : (s.status === 'failed' ? 'st-failed' : 'st-completed');
              const toolsChips = (s.tools || []).map((t) => {
                const tm = ALL_TOOL_META[t] || { icon: '🔍', label: t };
                return `<span class="tool-chip-sm">${tm.icon} ${this._esc(tm.label)}</span>`;
              }).join('');

              if (isSonar) {
                const gateBadge = s.status === 'completed'
                  ? (s.quality_gate_failed
                    ? `<span class="gate-badge gate-fail" style="padding:3px 9px;font-size:11px;">❌ Gate Failed</span>`
                    : `<span class="gate-badge gate-pass" style="padding:3px 9px;font-size:11px;">✅ Analysis OK</span>`)
                  : '';
                return `
                  <div class="hist-row" data-open-sonar-project="${this._esc(s.project_key || '')}">
                    <div class="hist-main">
                      <div class="hist-top">
                        <span class="hist-name">${this._esc(s.target_name)}</span>
                        <span class="st-badge ${stClass}">${this._esc(s.status)}</span>
                        ${toolsChips}
                      </div>
                      <div class="hist-meta">
                        <span>🕒 ${this._esc(this._fmtTimestamp(s.created_at))}</span>
                        ${s.duration_sec != null ? `<span>⏱ ${this._esc(this._fmtDuration(s.duration_sec))}</span>` : ''}
                        <span style="font-family:monospace;opacity:0.75;">#${this._esc(String(s.job_id).slice(0, 16))}</span>
                      </div>
                    </div>
                    <div class="hist-right">
                      ${gateBadge}
                      ${(s.log_tail || s.error) ? `<button type="button" class="btn sm" data-sonar-log-idx="${idx}">📋 Logs</button>` : ''}
                      <button type="button" class="btn sm" data-open-sonar-project="${this._esc(s.project_key || '')}">${this._isActiveStatus(s.status) ? 'View Live →' : 'Code Quality →'}</button>
                    </div>
                  </div>
                `;
              }

              return `
                <div class="hist-row" data-open-report="${this._esc(s.job_id)}">
                  <div class="hist-main">
                    <div class="hist-top">
                      <span class="hist-name">${this._esc(s.target_name)}</span>
                      <span class="st-badge ${stClass}">${this._esc(s.status)}</span>
                      ${toolsChips}
                    </div>
                    <div class="hist-meta">
                      <span>🕒 ${this._esc(this._fmtTimestamp(s.created_at))}</span>
                      ${s.duration_sec != null ? `<span>⏱ ${this._esc(this._fmtDuration(s.duration_sec))}</span>` : ''}
                      <span style="font-family:monospace;opacity:0.75;">#${this._esc(String(s.job_id).slice(0, 12))}</span>
                    </div>
                  </div>
                  <div class="hist-right">
                    <div class="sev-strip">${s.status === 'completed' ? this._renderSeverityChips(s.counts, false) : ''}</div>
                    ${s.status === 'completed' ? `<button type="button" class="btn sm" data-export-job="${this._esc(s.job_id)}" title="Export report (Markdown / SARIF / JSON)">📤 Export</button>` : ''}
                    <button type="button" class="btn sm" data-open-report="${this._esc(s.job_id)}">Inspect →</button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        `}
      `;
    }

    // Renders the Report Inspector tab with baseline diff badges, multi-axis filters, and progressive pagination.
    _renderReportTab() {
      const scans = (this._data && this._data.scans) || [];
      if (!scans.length && !this._reportData) {
        return `<div class="empty">No scan reports available yet. Run your first scan from the <strong>Scan & Targets</strong> tab.</div>`;
      }

      const scanOpts = scans.map((s) => {
        const tot = (s.counts && s.counts.total) || 0;
        const lbl = `${s.target_name} · ${s.status} (${tot}) · ${this._fmtRelTime(s.created_at)}`;
        return `<option value="${this._esc(s.job_id)}" ${s.job_id === this._selectedJobId ? 'selected' : ''}>${this._esc(lbl)}</option>`;
      }).join('');

      const rep = this._reportData && this._reportData.scan;
      const diff = this._reportData && this._reportData.diff;

      let bodyHtml = '';
      if (this._reportLoading && (!rep || rep.job_id !== this._selectedJobId)) {
        bodyHtml = `<div class="empty">⏳ Loading scan report…</div>`;
      } else if (this._reportError) {
        bodyHtml = `<div class="callout err"><span>❌ ${this._esc(this._reportError)}</span><button type="button" class="btn sm" data-action="reload-report">Retry</button></div>`;
      } else if (!rep) {
        bodyHtml = `<div class="empty">Select a scan above to inspect its findings.</div>`;
      } else {
        const allFindings = Array.isArray(rep.findings) ? rep.findings : [];
        const activeFindings = allFindings.filter((f) => !f.suppressed);
        const suppressedCount = allFindings.length - activeFindings.length;
        const visibleBase = this._showSuppressedFindings ? allFindings : activeFindings;
        const q = this._findingQuery.trim().toLowerCase();
        const filtered = visibleBase.filter((f) => {
          if (this._findingSev !== 'all' && f.severity !== this._findingSev) return false;
          if (this._findingTool !== 'all' && f.scanner !== this._findingTool) return false;
          if (this._findingNewOnly && !f.is_new) return false;
          if (q) {
            const hay = `${f.rule_id} ${f.file} ${f.message} ${f.snippet} ${f.scanner}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
        const shown = filtered.slice(0, this._findingLimit);
        const byScanner = rep.by_scanner || {};
        const stClass = this._isActiveStatus(rep.status) ? 'st-running' : (rep.status === 'failed' ? 'st-failed' : 'st-completed');

        bodyHtml = `
          <div class="card">
            <div class="card-top">
              <div>
                <div class="card-name">
                  <span>🔍 ${this._esc(rep.target_name)}</span>
                  <span class="st-badge ${stClass}">${this._esc(rep.status)}</span>
                </div>
                <div class="card-desc">
                  Job <code>${this._esc(rep.job_id)}</code> · Started ${this._esc(this._fmtTimestamp(rep.started_at || rep.created_at))}
                  ${rep.duration_sec != null ? ` · Duration ${this._esc(this._fmtDuration(rep.duration_sec))}` : ''}
                </div>
              </div>
              ${diff && diff.has_baseline ? `
                <div class="diff-pill">
                  <span style="color:${diff.new_count > 0 ? '#fda4af' : '#94a3b8'};">+${diff.new_count} New</span>
                  <span>·</span>
                  <span style="color:${diff.resolved_count > 0 ? '#6ee7b7' : '#94a3b8'};">-${diff.resolved_count} Resolved</span>
                </div>
              ` : ''}
            </div>

            ${rep.error ? `<div class="callout err"><span>⚠️ ${this._esc(rep.error)}</span></div>` : ''}

            <div class="sev-strip">
              <button type="button" class="chip ${this._findingSev === 'all' ? 'active' : ''}" data-sev-filter="all">All (${activeFindings.length})</button>
              ${this._renderSeverityChips(rep.counts, true)}
            </div>

            <div class="filter-bar">
              <input type="search" class="text-in" id="sec-find-search" value="${this._esc(this._findingQuery)}" placeholder="Filter by file, rule ID, message, or snippet…" />
              <button type="button" class="chip ${this._findingTool === 'all' ? 'active' : ''}" data-tool-filter="all">All Tools</button>
              ${Object.keys(TOOL_META).map((tk) => {
                const cnt = byScanner[tk] || 0;
                const tm = TOOL_META[tk];
                return `<button type="button" class="chip ${this._findingTool === tk ? 'active' : ''}" data-tool-filter="${tk}">${tm.icon} ${tm.label} (${cnt})</button>`;
              }).join('')}
              ${diff && diff.has_baseline && diff.new_count > 0 ? `
                <button type="button" class="chip ${this._findingNewOnly ? 'active' : ''}" data-action="toggle-new-only">✨ New Only (${diff.new_count})</button>
              ` : ''}
              ${suppressedCount > 0 ? `
                <button type="button" class="chip ${this._showSuppressedFindings ? 'active' : ''}" data-action="toggle-suppressed-findings">🙈 ${this._showSuppressedFindings ? 'Hide' : 'Show'} Suppressed (${suppressedCount})</button>
              ` : ''}
            </div>
          </div>

          ${this._isActiveStatus(rep.status) ? `
            <div class="callout live"><span>⏳ Scan is currently <strong>${this._esc(rep.status)}</strong> on LXC 105 — auto-refreshing every 2.5s…</span></div>
          ` : (filtered.length === 0 ? `
            <div class="empty">
              ${activeFindings.length === 0
                ? (suppressedCount > 0
                  ? `🎉 <strong>Clean scan!</strong> Zero active issues (${suppressedCount} accepted false positive${suppressedCount === 1 ? '' : 's'} suppressed).`
                  : '🎉 <strong>Clean scan!</strong> Zero issues reported by the selected scanners.')
                : 'No findings match the current filters.'}
            </div>
          ` : `
            <div class="finding-list">
              ${shown.map((f, idx) => {
                const sm = SEV_META[f.severity] || SEV_META.info;
                const tm = TOOL_META[f.scanner] || { icon: '🔍', label: f.scanner || 'scanner' };
                const loc = f.file ? (f.line ? `${f.file}:${f.line}` : f.file) : '';
                return `
                  <div class="finding-card" style="border-left-color:${f.suppressed ? '#a855f7' : sm.color};${f.suppressed ? 'opacity:0.68;' : ''}" data-finding-idx="${idx}">
                    <div class="f-head">
                      <div class="f-badges">
                        <span class="sev-pill" style="background:${sm.bg};border:1px solid ${sm.border};color:${sm.color};">${this._esc(sm.label)}</span>
                        <span class="tool-chip-sm">${tm.icon} ${this._esc(tm.label)}</span>
                        ${f.is_new ? `<span class="sev-pill" style="background:rgba(244,63,94,0.18);border:1px solid rgba(251,113,133,0.48);color:#fda4af;">NEW</span>` : ''}
                        ${f.suppressed ? `<span class="sev-pill" style="background:rgba(168,85,247,0.18);border:1px solid rgba(192,132,252,0.5);color:#d8b4fe;">🙈 SUPPRESSED</span>` : ''}
                        <span class="f-rule">${this._esc(f.rule_id || 'rule')}</span>
                      </div>
                      ${loc ? `<span class="f-loc">${this._esc(loc)}</span>` : ''}
                    </div>
                    ${f.message ? `<div class="f-msg">${this._esc(f.message)}</div>` : ''}
                    ${f.suppressed && f.suppression_reason ? `<div class="f-msg" style="color:#d8b4fe;font-size:12px;">Reason: ${this._esc(f.suppression_reason)}</div>` : ''}
                    ${f.snippet ? `<pre class="f-snip">${this._esc(f.snippet.length > 220 ? f.snippet.slice(0, 220) + '…' : f.snippet)}</pre>` : ''}
                  </div>
                `;
              }).join('')}
              ${filtered.length > shown.length ? `
                <div style="text-align:center;margin-top:4px;">
                  <button type="button" class="btn" data-action="show-more-findings">Show More (${filtered.length - shown.length} remaining)</button>
                </div>
              ` : ''}
            </div>
          `)}
        `;

        // Stash currently filtered slice for click-to-inspect
        this._renderedFindings = shown;
      }

      const canExport = Boolean(rep && rep.status === 'completed');

      return `
        <div class="report-bar">
          <select class="scan-select" id="sec-scan-select">${scanOpts}</select>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            ${canExport ? `
              <button type="button" class="btn sm primary" data-action="copy-fix-prompt">📋 Copy Fix Prompt</button>
              <button type="button" class="btn sm" data-action="open-export">📤 Export</button>
            ` : ''}
            <button type="button" class="btn sm" data-action="reload-report">🔄 Refresh</button>
          </div>
        </div>
        ${bodyHtml}
      `;
    }

    _fmtCompactInt(n) {
      const v = Number(n || 0);
      if (!Number.isFinite(v)) return '0';
      if (v >= 1000000) return `${(v / 1000000).toFixed(1)}M`;
      if (v >= 10000) return `${(v / 1000).toFixed(1)}k`;
      return Math.round(v).toLocaleString();
    }

    // Renders the Code Quality tab (Quality Gate banner, 7 KPI cards, and desktop table / mobile issue cards).
    _renderSonarQubeTab() {
      if (this._isHubRestricted()) {
        return `<div class="empty">Code Quality & Quality Gate controls are restricted for this user.</div>`;
      }
      const sq = this._sonarData || {};
      const srv = sq.server || (this._data && this._data.sonarqube) || {};
      const sqUrl = this._stripTrailingSlashes(srv.url || '');
      const projects = Array.isArray(sq.projects) ? sq.projects : [];
      const selectedKey = this._sonarProjectKey || sq.selected_project || (projects[0] && projects[0].key) || '';
      const activeProj = projects.find((p) => p.key === selectedKey) || null;
      const summary = sq.summary || null;
      const gate = (summary && summary.quality_gate) || { status: 'NONE', label: 'NONE', tone: 'none', failing_conditions: [] };
      const measures = (summary && summary.measures) || {};
      const allIssues = Array.isArray(sq.issues) ? sq.issues : [];

      if (this._sonarLoading && !this._sonarData) {
        return `<div class="empty">⏳ Connecting to SonarQube at <code>${this._esc(sqUrl)}</code>…</div>`;
      }
      if (!srv.online) {
        return `
          <div class="callout err">
            <span>🔴 SonarQube is offline or unreachable at <code>${this._esc(sqUrl)}</code>${srv.error ? `: ${this._esc(srv.error)}` : ''}.</span>
            <button type="button" class="btn sm" data-action="refresh-sonar">🔄 Retry</button>
          </div>
        `;
      }
      if (!srv.api_key_configured) {
        return `
          <div class="callout warn">
            <span>🔑 <strong>SonarQube token not configured.</strong> Add <code>sonarqube_api_key</code> to <code>/config/secrets.yaml</code> via ⚙️ Config.</span>
            <button type="button" class="btn sm primary" data-action="open-config">Configure Token</button>
          </div>
        `;
      }

      const gateToneClass = gate.tone === 'pass'
        ? 'gate-pass'
        : (gate.tone === 'fail' ? 'gate-fail' : (gate.tone === 'warn' ? 'gate-warn' : 'gate-none'));
      const gateIcon = gate.tone === 'pass' ? '✅' : (gate.tone === 'fail' ? '❌' : (gate.tone === 'warn' ? '⚠️' : '⚪'));

      const activeSonarIssues = allIssues.filter((it) => !it.suppressed);
      const suppressedSonarCount = allIssues.length - activeSonarIssues.length;
      const visibleSonarBase = this._showSuppressedSonar ? allIssues : activeSonarIssues;

      // Dynamic severity & type lists from visible issues
      const sevOrder = ['BLOCKER', 'CRITICAL', 'HIGH', 'MAJOR', 'MEDIUM', 'MINOR', 'LOW', 'INFO'];
      const presentSevs = Array.from(new Set(visibleSonarBase.map((i) => String(i.severity || 'INFO').toUpperCase())))
        .sort((a, b) => (sevOrder.indexOf(a) === -1 ? 99 : sevOrder.indexOf(a)) - (sevOrder.indexOf(b) === -1 ? 99 : sevOrder.indexOf(b)));
      const presentTypes = Array.from(new Set(visibleSonarBase.map((i) => String(i.type || 'CODE_SMELL').toUpperCase())))
        .sort((a, b) => a.localeCompare(b));

      const q = this._sonarQuery.trim().toLowerCase();
      const filteredIssues = visibleSonarBase.filter((it) => {
        if (this._sonarSevFilter !== 'all' && String(it.severity || '').toUpperCase() !== this._sonarSevFilter) return false;
        if (this._sonarTypeFilter !== 'all' && String(it.type || '').toUpperCase() !== this._sonarTypeFilter) return false;
        if (q) {
          const hay = `${it.severity} ${it.type} ${it.rule} ${it.file} ${it.component} ${it.message}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      this._renderedSonarIssues = filteredIssues;

      const gradeChip = (grade) => {
        const g = String(grade || '—').toUpperCase();
        if (!['A', 'B', 'C', 'D', 'E'].includes(g)) return '';
        return `<span class="grade-chip grade-${g}">Grade ${g}</span>`;
      };

      const projectDashUrl = selectedKey
        ? `${sqUrl}/dashboard?id=${encodeURIComponent(selectedKey)}`
        : sqUrl;

      const hasCov = measures.coverage !== null && measures.coverage !== undefined && measures.coverage !== '';
      const covVal = hasCov ? Number(measures.coverage) : null;
      const covColor = covVal === null
        ? '#94a3b8'
        : (covVal >= 80 ? '#34d399' : (covVal >= 50 ? '#fbbf24' : '#f87171'));
      const covDisplay = covVal !== null ? `${covVal.toFixed(1)}%` : '—';
      const linesToCover = Number(measures.lines_to_cover || 0);
      const coveredLines = Number(measures.covered_lines || 0);
      const hasNewCov = measures.new_coverage !== null && measures.new_coverage !== undefined && measures.new_coverage !== '';
      const covSub = covVal === null
        ? 'No coverage report yet'
        : (linesToCover > 0
          ? `${this._fmtCompactInt(coveredLines)}/${this._fmtCompactInt(linesToCover)} lines · Goal ≥80%`
          : (hasNewCov ? `New: ${Number(measures.new_coverage).toFixed(1)}% · Goal ≥80%` : 'Goal ≥ 80%'));

      return `
        <div class="sec-hdr" style="flex-wrap:wrap;">
          <div>
            <h3 class="sec-title">🧬 Code Quality & Quality Gate</h3>
            <span class="sec-sub">Direct SonarQube Web API · ${this._esc(sqUrl)}</span>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn sm primary" data-action="new-sonar-project">+ New Project</button>
            <button type="button" class="btn sm" data-action="refresh-sonar">🔄 Refresh</button>
            ${selectedKey ? `<a class="btn sm" href="${this._esc(projectDashUrl)}" target="_blank" rel="noopener noreferrer">↗ Open Project</a>` : ''}
          </div>
        </div>

        ${this._sonarError ? `<div class="callout err"><span>❌ ${this._esc(this._sonarError)}</span></div>` : ''}
        ${sq.projects_error ? `<div class="callout err"><span>⚠️ Failed to list projects: ${this._esc(sq.projects_error)}</span></div>` : ''}

        ${!selectedKey ? `
          <div class="empty">
            No SonarQube projects found yet. Click <strong>+ New Project</strong> above to provision one directly from Home Assistant.
          </div>
        ` : `
          <div class="card">
            <div class="card-top">
              <div>
                <div class="card-name">
                  <span>📦 ${this._esc((activeProj && activeProj.name) || (summary && summary.name) || selectedKey)}</span>
                  <span class="gate-badge ${gateToneClass}">${gateIcon} Quality Gate: ${this._esc(gate.label || 'NONE')}</span>
                </div>
                <div class="card-desc">
                  Key <code>${this._esc(selectedKey)}</code> · Last analysis:
                  <strong>${activeProj && activeProj.lastAnalysisDate ? this._esc(this._fmtTimestamp(activeProj.lastAnalysisDate)) + ' (' + this._esc(this._fmtRelTime(activeProj.lastAnalysisDate)) + ')' : 'Not yet analyzed'}</strong>
                </div>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                ${gradeChip(measures.reliability_grade)}
                ${gradeChip(measures.security_grade)}
                ${gradeChip(measures.sqale_grade)}
              </div>
            </div>
            ${Array.isArray(gate.failing_conditions) && gate.failing_conditions.length ? `
              <div class="sq-cond-list">
                ${gate.failing_conditions.map((c) => `
                  <span class="sq-cond">⚠️ ${this._esc(c.metric)}: ${this._esc(c.actual || '?')} (threshold ${this._esc(c.threshold || '?')})</span>
                `).join('')}
              </div>
            ` : (gate.tone === 'pass' && (!gate.conditions || !gate.conditions.length) && (Number(measures.bugs || 0) > 0 || Number(measures.vulnerabilities || 0) > 0) ? `
              <div style="font-size:12px;color:#cbd5e1;background:rgba(56,189,248,0.1);border:1px solid rgba(56,189,248,0.28);border-radius:10px;padding:7px 10px;">
                ℹ️ <strong>Passed on New Code (baseline):</strong> SonarQube's default <em>Sonar way</em> gate only evaluates new code since the previous version. Add Overall Code conditions in SonarQube if you want legacy bugs/vulnerabilities to fail the gate.
              </div>
            ` : '')}
          </div>

          <div class="sq-kpi-grid">
            <div class="kpi">
              <span class="kpi-lbl">Bugs</span>
              <span class="kpi-val" style="color:${Number(measures.bugs || 0) > 0 ? '#f87171' : '#34d399'};">${Number(measures.bugs || 0).toLocaleString()}</span>
              <span class="kpi-sub">Reliability: ${this._esc(measures.reliability_grade || '—')}</span>
            </div>
            <div class="kpi">
              <span class="kpi-lbl">Vulnerabilities</span>
              <span class="kpi-val" style="color:${Number(measures.vulnerabilities || 0) > 0 ? '#f87171' : '#34d399'};">${Number(measures.vulnerabilities || 0).toLocaleString()}</span>
              <span class="kpi-sub">Security: ${this._esc(measures.security_grade || '—')}</span>
            </div>
            <div class="kpi">
              <span class="kpi-lbl">Code Smells</span>
              <span class="kpi-val" style="color:${Number(measures.code_smells || 0) > 0 ? '#fbbf24' : '#34d399'};">${Number(measures.code_smells || 0).toLocaleString()}</span>
              <span class="kpi-sub">Maintainability: ${this._esc(measures.sqale_grade || '—')}</span>
            </div>
            <div class="kpi">
              <span class="kpi-lbl">Security Hotspots</span>
              <span class="kpi-val" style="color:${Number(measures.security_hotspots || 0) > 0 ? '#fb923c' : '#34d399'};">${Number(measures.security_hotspots || 0).toLocaleString()}</span>
              <span class="kpi-sub">Needs review</span>
            </div>
            <div class="kpi clickable" data-tab="tests" title="Open Unit Test Results & per-module coverage breakdown">
              <span class="kpi-lbl">Coverage</span>
              <span class="kpi-val" style="color:${covColor};">${covDisplay}</span>
              <span class="kpi-sub">${this._esc(covSub)}</span>
            </div>
            <div class="kpi">
              <span class="kpi-lbl">Duplication %</span>
              <span class="kpi-val" style="color:${Number(measures.duplicated_lines_density || 0) > 5 ? '#fbbf24' : '#38bdf8'};">${Number(measures.duplicated_lines_density || 0).toFixed(1)}%</span>
              <span class="kpi-sub">Duplicated lines</span>
            </div>
            <div class="kpi clickable" data-action="open-sonar-ncloc" title="Click to inspect Lines of Code breakdown by folder and language">
              <span class="kpi-lbl">Lines of Code</span>
              <span class="kpi-val">${this._fmtCompactInt(measures.ncloc || 0)}</span>
              <span class="kpi-sub">${Number(measures.ncloc || 0).toLocaleString()} ncloc · Breakdown ↗</span>
            </div>
          </div>

          <div class="sec-hdr" style="margin-top:4px;flex-wrap:wrap;">
            <div>
              <h3 class="sec-title">🐛 Open SonarQube Issues (${filteredIssues.length.toLocaleString()}${filteredIssues.length !== activeSonarIssues.length ? ' / ' + activeSonarIssues.length.toLocaleString() : ''}${Number(sq.total_issues || 0) > allIssues.length ? ' of ' + Number(sq.total_issues).toLocaleString() + ' total' : ''})</h3>
              ${(() => {
                const shownCnt = Math.min(filteredIssues.length, this._sonarDisplayLimit || 60);
                const notes = [];
                if (filteredIssues.length > shownCnt) notes.push(`Showing ${shownCnt.toLocaleString()} of ${filteredIssues.length.toLocaleString()} in table`);
                if (suppressedSonarCount > 0) notes.push(`${suppressedSonarCount} suppressed via Ignores`);
                return notes.length ? `<span class="sec-sub">${this._esc(notes.join(' · '))}</span>` : '';
              })()}
            </div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              ${sq.issues_error ? `<span class="sec-sub" style="color:#fca5a5;">${this._esc(sq.issues_error)}</span>` : ''}
              ${filteredIssues.length > 0 ? `<button type="button" class="btn sm primary" data-action="copy-sonar-bulk">🤖 Copy ${filteredIssues.length === activeSonarIssues.length ? 'All' : 'Filtered'} (${filteredIssues.length.toLocaleString()}) for Antigravity</button>` : ''}
            </div>
          </div>

          <div class="filter-bar">
            <input type="search" class="text-in" id="sq-issue-search" value="${this._esc(this._sonarQuery)}" placeholder="Filter by rule, file, or message…" />
            <button type="button" class="chip ${this._sonarSevFilter === 'all' ? 'active' : ''}" data-sq-sev="all">All Severities</button>
            ${presentSevs.map((sv) => `
              <button type="button" class="chip ${this._sonarSevFilter === sv ? 'active' : ''}" data-sq-sev="${this._esc(sv)}">${this._esc(sv)}</button>
            `).join('')}
            <button type="button" class="chip ${this._sonarTypeFilter === 'all' ? 'active' : ''}" data-sq-type="all">All Types</button>
            ${presentTypes.map((tp) => `
              <button type="button" class="chip ${this._sonarTypeFilter === tp ? 'active' : ''}" data-sq-type="${this._esc(tp)}">${this._esc(tp.replace(/_/g, ' '))}</button>
            `).join('')}
            ${suppressedSonarCount > 0 ? `
              <button type="button" class="chip ${this._showSuppressedSonar ? 'active' : ''}" data-action="toggle-suppressed-sonar">🙈 ${this._showSuppressedSonar ? 'Hide' : 'Show'} Suppressed (${suppressedSonarCount})</button>
            ` : ''}
          </div>

          ${filteredIssues.length === 0 ? `
            <div class="empty">
              ${activeSonarIssues.length === 0
                ? (suppressedSonarCount > 0
                  ? `🎉 <strong>Zero active SonarQube issues</strong> (${suppressedSonarCount} accepted false positive${suppressedSonarCount === 1 ? '' : 's'} suppressed).`
                  : '🎉 <strong>Zero open issues</strong> reported for this project in SonarQube.')
                : 'No open issues match your current filters.'}
            </div>
          ` : (() => {
            const shownIssues = filteredIssues.slice(0, this._sonarDisplayLimit || 60);
            const remainingCnt = Math.max(0, filteredIssues.length - shownIssues.length);
            return `
            <div class="sq-table-wrap">
              <table class="sq-table">
                <thead>
                  <tr>
                    <th>Severity</th>
                    <th>Type</th>
                    <th>Rule</th>
                    <th>File:Line</th>
                    <th>Message</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  ${shownIssues.map((it, idx) => {
                    const sm = SEV_META[it.canonical_severity] || SEV_META.info;
                    const loc = it.file ? (it.line ? `${it.file}:${it.line}` : it.file) : (it.component || '—');
                    return `
                      <tr data-sq-issue-idx="${idx}" style="${it.suppressed ? 'opacity:0.62;' : ''}">
                        <td><span class="sev-pill" style="background:${sm.bg};border:1px solid ${sm.border};color:${sm.color};">${this._esc(it.severity || 'INFO')}</span>${it.suppressed ? ` <span class="sev-pill" style="background:rgba(168,85,247,0.18);border:1px solid rgba(192,132,252,0.5);color:#d8b4fe;">🙈</span>` : ''}</td>
                        <td><span class="tool-chip-sm">${this._esc((it.type || 'CODE_SMELL').replace(/_/g, ' '))}</span></td>
                        <td class="sq-mono">${this._esc(it.rule || '—')}</td>
                        <td class="sq-mono" style="color:#7dd3fc;">${this._esc(loc)}</td>
                        <td style="line-height:1.4;">${this._esc(it.message || '')}</td>
                        <td style="white-space:nowrap;"><button type="button" class="btn sm" data-sq-copy-idx="${idx}" title="Copy issue prompt for Antigravity">📋 Copy</button></td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </div>

            <div class="sq-mobile-issues">
              ${shownIssues.map((it, idx) => {
                const sm = SEV_META[it.canonical_severity] || SEV_META.info;
                const loc = it.file ? (it.line ? `${it.file}:${it.line}` : it.file) : (it.component || '—');
                return `
                  <div class="finding-card" style="border-left-color:${it.suppressed ? '#a855f7' : sm.color};${it.suppressed ? 'opacity:0.65;' : ''}" data-sq-issue-idx="${idx}">
                    <div class="f-head">
                      <div class="f-badges">
                        <span class="sev-pill" style="background:${sm.bg};border:1px solid ${sm.border};color:${sm.color};">${this._esc(it.severity || 'INFO')}</span>
                        <span class="tool-chip-sm">${this._esc((it.type || 'CODE_SMELL').replace(/_/g, ' '))}</span>
                        ${it.suppressed ? `<span class="sev-pill" style="background:rgba(168,85,247,0.18);border:1px solid rgba(192,132,252,0.5);color:#d8b4fe;">🙈 SUPPRESSED</span>` : ''}
                        <span class="f-rule">${this._esc(it.rule || '')}</span>
                      </div>
                      <button type="button" class="btn sm" data-sq-copy-idx="${idx}" title="Copy issue prompt for Antigravity">📋 Copy</button>
                    </div>
                    <span class="f-loc">${this._esc(loc)}</span>
                    <div class="f-msg">${this._esc(it.message || '')}</div>
                  </div>
                `;
              }).join('')}
            </div>

            ${remainingCnt > 0 ? `
              <div style="display:flex;justify-content:center;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px;">
                <span style="font-size:12px;color:#94a3b8;">Showing ${shownIssues.length.toLocaleString()} of ${filteredIssues.length.toLocaleString()} issues</span>
                <button type="button" class="btn sm" data-action="sq-show-more">Show More (+${Math.min(100, remainingCnt)})</button>
                <button type="button" class="btn sm primary" data-action="sq-show-all">Show All (${filteredIssues.length.toLocaleString()})</button>
              </div>
            ` : ''}
          `; })()}
        `}
      `;
    }

    // Renders the Unit Test Results tab (pass/fail summary, >= 80% coverage KPIs, module/test sub-tabs, and history).
    _renderTestResultsTab() {
      if (this._isHubRestricted()) {
        return `<div class="empty">Unit Test Results are restricted for this user.</div>`;
      }
      const td = this._testData || {};
      const statusTr = (this._data && this._data.test_results) || {};
      const runnerAvailable = td.runner_available !== undefined ? Boolean(td.runner_available) : Boolean(statusTr.runner_available);
      const isRunning = Boolean(this._testRunning || td.running || statusTr.running);
      const latest = td.latest || null;
      const history = Array.isArray(td.history) && td.history.length
        ? td.history
        : (Array.isArray(statusTr.history) ? statusTr.history : []);

      const counts = (latest && latest.counts) || { total: 0, passed: 0, failed: 0, errors: 0, skipped: 0 };
      const cov = (latest && latest.coverage) || { total_lines: 0, covered_lines: 0, missed_lines: 0, percent: 0, xml_ready: false };
      const modules = (latest && Array.isArray(latest.modules)) ? latest.modules : [];
      const suites = (latest && Array.isArray(latest.suites)) ? latest.suites : [];
      const tests = (latest && Array.isArray(latest.tests)) ? latest.tests : [];
      const failedTests = tests.filter((t) => t.status === 'failed' || t.status === 'error');
      const xmlReady = Boolean(cov.xml_ready || td.coverage_xml_ready || statusTr.coverage_xml_ready);
      const covPct = Number(cov.percent || 0);
      const covColor = covPct >= 80 ? '#34d399' : (covPct >= 50 ? '#fbbf24' : '#f87171');
      const passingSuites = suites.filter((s) => Number(s.failed || 0) === 0 && Number(s.errors || 0) === 0).length;

      const q = String(this._testQuery || '').trim().toLowerCase();
      const activeSubTab = this._testSubTab || 'modules';
      const activeStatusFilter = this._testStatusFilter || 'all';
      const filteredModules = modules.filter((m) => {
        if (!q) return true;
        return `${m.module} ${m.filename} ${m.missing_ranges}`.toLowerCase().includes(q);
      });
      const filteredTests = tests.filter((t) => {
        const st = String(t.status || 'passed').toLowerCase();
        if (activeStatusFilter === 'passed' && st !== 'passed') return false;
        if (activeStatusFilter === 'failed' && st !== 'failed' && st !== 'error') return false;
        if (activeStatusFilter === 'skipped' && st !== 'skipped') return false;
        if (q) {
          const hay = `${t.id} ${t.suite} ${t.class_name} ${t.name} ${t.message}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      this._renderedTestItems = filteredTests;

      const triggerLabel = (trig) => {
        const s = String(trig || 'manual');
        if (s.startsWith('pre_sonar:')) return `Pre-Sonar (${s.slice('pre_sonar:'.length)})`;
        if (s === 'manual') return 'Manual Run';
        return s;
      };

      const covBar = (pct) => {
        const clamped = Math.max(0, Math.min(100, Number(pct || 0)));
        const col = clamped >= 80 ? '#34d399' : (clamped >= 50 ? '#fbbf24' : '#f87171');
        return `
          <div class="cov-cell">
            <div class="cov-bar"><div class="cov-fill" style="width:${clamped.toFixed(1)}%;background:${col};"></div></div>
            <span style="font-weight:800;color:${col};min-width:44px;text-align:right;">${clamped.toFixed(1)}%</span>
          </div>
        `;
      };

      return `
        <div class="sec-hdr" style="flex-wrap:wrap;">
          <div>
            <h3 class="sec-title">🧪 Unit Test Results & Coverage</h3>
            <span class="sec-sub">Runs automatically before SonarQube scans to generate fresh <code>coverage.xml</code></span>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            ${failedTests.length > 0 ? `<button type="button" class="btn sm danger" data-action="copy-test-failures">🤖 Copy ${failedTests.length} Failure${failedTests.length === 1 ? '' : 's'}</button>` : ''}
            <button type="button" class="btn sm" data-action="refresh-tests" ${this._testLoading ? 'disabled' : ''}>🔄 Refresh</button>
            <button type="button" class="btn sm primary" data-action="run-unit-tests" ${(!runnerAvailable || isRunning) ? 'disabled' : ''}>
              ${isRunning ? '⏳ Running Tests…' : '▶ Run Unit Tests'}
            </button>
          </div>
        </div>

        ${this._testError ? `<div class="callout err"><span>❌ ${this._esc(this._testError)}</span></div>` : ''}
        ${!runnerAvailable ? `
          <div class="callout warn">
            <span>⚠️ Unit test suite not found at <code>/config/testing/run_tests.py</code>. Deploy via <code>deploy.ps1</code> to enable live pre-Sonar & on-demand testing.</span>
          </div>
        ` : ''}
        ${isRunning ? `
          <div class="callout live">
            <span>🧪 <strong>Running Home Hub unit test suite…</strong> Measuring line coverage & writing Cobertura <code>coverage.xml</code>.</span>
          </div>
        ` : ''}

        ${!latest ? `
          <div class="empty">
            ${this._testLoading ? '⏳ Loading test results…' : 'No unit test runs recorded on Home Assistant yet. Click <strong>▶ Run Unit Tests</strong> above or run a scan with <strong>🧬 SonarQube</strong> enabled.'}
          </div>
        ` : `
          <div class="card">
            <div class="card-top">
              <div>
                <div class="card-name">
                  <span>📦 Home Hub Unit Suite</span>
                  <span class="gate-badge ${latest.passed ? 'gate-pass' : 'gate-fail'}">${latest.passed ? '✅ PASSED' : '❌ FAILED'}</span>
                  <span class="tool-chip-sm">${this._esc(triggerLabel(latest.trigger))}</span>
                </div>
                <div class="card-desc">
                  Last run: <strong>${this._esc(this._fmtTimestamp(latest.run_at))} (${this._esc(this._fmtRelTime(latest.run_at))})</strong>
                  · Duration <strong>${this._esc(this._fmtDuration(latest.duration_sec))}</strong>
                  · Goal <strong>≥ ${Number(latest.threshold || 80).toFixed(0)}%</strong>
                </div>
              </div>
              <span class="tool-chip-sm" style="${xmlReady ? 'border-color:rgba(52,211,153,0.45);color:#6ee7b7;' : 'border-color:rgba(148,163,184,0.3);color:#94a3b8;'}">
                ${xmlReady ? '📄 coverage.xml Ready' : '📄 No XML Yet'}
              </span>
            </div>
            ${latest.error ? `<div class="callout err" style="margin-top:4px;"><span>⚠️ ${this._esc(latest.error)}</span></div>` : ''}
          </div>

          <div class="sq-kpi-grid">
            <div class="kpi">
              <span class="kpi-lbl">Test Status</span>
              <span class="kpi-val" style="color:${latest.tests_passed ? '#34d399' : '#f87171'};">${latest.tests_passed ? 'PASS' : 'FAIL'}</span>
              <span class="kpi-sub">${this._esc(this._fmtDuration(latest.duration_sec))}</span>
            </div>
            <div class="kpi">
              <span class="kpi-lbl">Tests Passed</span>
              <span class="kpi-val" style="color:${(counts.failed + counts.errors) > 0 ? '#f87171' : '#34d399'};">${Number(counts.passed || 0)} / ${Number(counts.total || 0)}</span>
              <span class="kpi-sub">Fail: ${Number(counts.failed || 0)} · Err: ${Number(counts.errors || 0)} · Skip: ${Number(counts.skipped || 0)}</span>
            </div>
            <div class="kpi">
              <span class="kpi-lbl">Unit Coverage</span>
              <span class="kpi-val" style="color:${covColor};">${covPct.toFixed(1)}%</span>
              <span class="kpi-sub">${Number(cov.covered_lines || 0).toLocaleString()} / ${Number(cov.total_lines || 0).toLocaleString()} lines</span>
            </div>
            <div class="kpi">
              <span class="kpi-lbl">Test Suites</span>
              <span class="kpi-val">${passingSuites} / ${suites.length}</span>
              <span class="kpi-sub">${modules.length} modules tracked</span>
            </div>
            <div class="kpi">
              <span class="kpi-lbl">Sonar XML</span>
              <span class="kpi-val" style="color:${xmlReady ? '#34d399' : '#94a3b8'};">${xmlReady ? 'Ready' : '—'}</span>
              <span class="kpi-sub">Auto-injected pre-Sonar</span>
            </div>
          </div>

          ${failedTests.length > 0 ? `
            <div class="callout err" style="flex-direction:column;align-items:stretch;gap:8px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <strong>❌ ${failedTests.length} Failing Test${failedTests.length === 1 ? '' : 's'}</strong>
                <button type="button" class="btn sm primary" data-action="copy-test-failures">🤖 Copy All Failures for Antigravity</button>
              </div>
              <div style="display:flex;flex-direction:column;gap:5px;">
                ${failedTests.slice(0, 8).map((ft) => `
                  <div style="font-size:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#fecaca;">
                    • ${this._esc(ft.id || ft.name)}
                  </div>
                `).join('')}
              </div>
            </div>
          ` : ''}

          <div class="filter-bar">
            <button type="button" class="chip ${this._testSubTab === 'modules' ? 'active' : ''}" data-test-subtab="modules">📊 Module Coverage (${modules.length})</button>
            <button type="button" class="chip ${this._testSubTab === 'tests' ? 'active' : ''}" data-test-subtab="tests">✅ Test Cases (${tests.length})</button>
            <input type="search" class="text-in" id="sec-test-search" value="${this._esc(this._testQuery)}" placeholder="${this._testSubTab === 'modules' ? 'Filter modules…' : 'Filter tests, suites, or tracebacks…'}" />
            ${this._testSubTab === 'tests' ? `
              <button type="button" class="chip ${this._testStatusFilter === 'all' ? 'active' : ''}" data-test-status="all">All</button>
              <button type="button" class="chip ${this._testStatusFilter === 'passed' ? 'active' : ''}" data-test-status="passed">Passed (${Number(counts.passed || 0)})</button>
              <button type="button" class="chip ${this._testStatusFilter === 'failed' ? 'active' : ''}" data-test-status="failed">Failed (${Number(counts.failed || 0) + Number(counts.errors || 0)})</button>
              ${Number(counts.skipped || 0) > 0 ? `<button type="button" class="chip ${this._testStatusFilter === 'skipped' ? 'active' : ''}" data-test-status="skipped">Skipped (${Number(counts.skipped || 0)})</button>` : ''}
            ` : ''}
          </div>

          ${this._testSubTab === 'modules' ? (
            filteredModules.length === 0 ? `<div class="empty">No modules match your search filter.</div>` : `
              <div class="sq-table-wrap">
                <table class="sq-table">
                  <thead>
                    <tr>
                      <th>Module</th>
                      <th>Stmts</th>
                      <th>Covered</th>
                      <th>Missed</th>
                      <th>Coverage</th>
                      <th>Missing Lines</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${filteredModules.map((m) => `
                      <tr>
                        <td class="sq-mono" style="color:#7dd3fc;">${this._esc(m.module)}</td>
                        <td>${Number(m.stmts || 0).toLocaleString()}</td>
                        <td style="color:#6ee7b7;">${Number(m.covered || 0).toLocaleString()}</td>
                        <td style="color:${Number(m.missed || 0) > 0 ? '#fbbf24' : '#94a3b8'};">${Number(m.missed || 0).toLocaleString()}</td>
                        <td>${covBar(m.percent)}</td>
                        <td class="sq-mono" style="color:#94a3b8;">${this._esc(m.missing_ranges || '-')}</td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
              <div class="sq-mobile-issues">
                ${filteredModules.map((m) => `
                  <div class="finding-card" style="border-left-color:${Number(m.percent || 0) >= 80 ? '#34d399' : (Number(m.percent || 0) >= 50 ? '#fbbf24' : '#f87171')};cursor:default;">
                    <div class="f-head">
                      <span class="f-loc">${this._esc(m.module)}</span>
                      <span style="font-size:12px;font-weight:800;color:${Number(m.percent || 0) >= 80 ? '#6ee7b7' : '#fbbf24'};">${Number(m.percent || 0).toFixed(1)}%</span>
                    </div>
                    ${covBar(m.percent)}
                    <div class="hist-meta">
                      <span>${Number(m.covered || 0)}/${Number(m.stmts || 0)} lines</span>
                      ${m.missing_ranges && m.missing_ranges !== '-' ? `<span>Miss: ${this._esc(m.missing_ranges)}</span>` : ''}
                    </div>
                  </div>
                `).join('')}
              </div>
            `
          ) : (
            filteredTests.length === 0 ? `<div class="empty">No test cases match your current filter.</div>` : `
              <div class="sq-table-wrap">
                <table class="sq-table">
                  <thead>
                    <tr>
                      <th>Status</th>
                      <th>Suite</th>
                      <th>Test Case</th>
                      <th>Duration</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${filteredTests.map((t, idx) => {
                      const st = String(t.status || 'passed').toLowerCase();
                      const stCls = st === 'passed' ? 'st-completed' : (st === 'skipped' ? 'st-running' : 'st-failed');
                      return `
                        <tr data-test-idx="${idx}">
                          <td><span class="st-badge ${stCls}">${this._esc(st)}</span></td>
                          <td class="sq-mono" style="color:#94a3b8;">${this._esc(t.suite || '')}</td>
                          <td class="sq-mono" style="color:#e2e8f0;">${this._esc(t.name || t.id || '')}</td>
                          <td style="white-space:nowrap;color:#94a3b8;">${this._esc(this._fmtDuration(t.duration_sec))}</td>
                        </tr>
                      `;
                    }).join('')}
                  </tbody>
                </table>
              </div>
              <div class="sq-mobile-issues">
                ${filteredTests.map((t, idx) => {
                  const st = String(t.status || 'passed').toLowerCase();
                  const stCol = st === 'passed' ? '#34d399' : (st === 'skipped' ? '#94a3b8' : '#f87171');
                  const stCls = st === 'passed' ? 'st-completed' : (st === 'skipped' ? 'st-running' : 'st-failed');
                  return `
                    <div class="finding-card" style="border-left-color:${stCol};" data-test-idx="${idx}">
                      <div class="f-head">
                        <span class="st-badge ${stCls}">${this._esc(st)}</span>
                        <span style="font-size:11.5px;color:#94a3b8;">${this._esc(this._fmtDuration(t.duration_sec))}</span>
                      </div>
                      <span class="f-rule">${this._esc(t.name || '')}</span>
                      <span class="f-loc" style="font-size:11px;">${this._esc(t.suite || '')}</span>
                    </div>
                  `;
                }).join('')}
              </div>
            `
          )}

          ${history.length > 1 ? `
            <div class="sec-hdr" style="margin-top:4px;">
              <h3 class="sec-title">🕒 Recent Test Runs</h3>
              <span class="sec-sub">Last ${history.length} runs</span>
            </div>
            <div class="test-hist-strip">
              ${history.slice(0, 8).map((h) => {
                const hc = h.counts || {};
                const hcov = Number((h.coverage && h.coverage.percent) || 0).toFixed(1);
                return `
                  <div class="test-hist-pill">
                    <span>${h.passed ? '✅' : '❌'}</span>
                    <span>${Number(hc.passed || 0)}/${Number(hc.total || 0)}</span>
                    <span style="color:${Number(hcov) >= 80 ? '#6ee7b7' : '#fbbf24'};">${hcov}%</span>
                    <span style="color:#94a3b8;">${this._esc(triggerLabel(h.trigger))} · ${this._esc(this._fmtRelTime(h.run_at))}</span>
                  </div>
                `;
              }).join('')}
            </div>
          ` : ''}
        `}
      `;
    }

    // Re-renders hero cards, active job callouts, scoped KPIs, and active tab while restoring search input focus/caret.
    _updateUI() {
      const root = this.shadowRoot && this.shadowRoot.getElementById('sec-root');
      if (!root) return;

      // Preserve active search input focus & cursor if re-rendering during typing
      const activeEl = this.shadowRoot.activeElement;
      const activeId = activeEl && activeEl.id ? activeEl.id : '';
      const selStart = activeEl && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;

      const d = this._data || {};
      const sc = d.scanner || {};
      const kpis = d.kpis || {};
      const overallCounts = kpis.latest_counts || {};
      const scans = Array.isArray(d.scans) ? d.scans : [];
      const activeJobsList = scans.filter((s) => this._isActiveStatus(s.status));
      const lastCompleted = scans.find((s) => String(s.status || '').toLowerCase() === 'completed') || null;
      const isLastScope = this._kpiScope !== 'overall';
      const activeCounts = isLastScope ? ((lastCompleted && lastCompleted.counts) || {}) : overallCounts;
      const critHigh = Number(activeCounts.critical || 0) + Number(activeCounts.high || 0);
      const lastJobIdAttr = isLastScope && lastCompleted && lastCompleted.job_id
        ? `data-open-report="${this._esc(lastCompleted.job_id)}"`
        : '';
      const lastCardClass = lastJobIdAttr ? 'kpi clickable' : 'kpi';
      const kpiContextHtml = isLastScope
        ? (lastCompleted
          ? `Showing <strong>Last Scan</strong> · <strong>${this._esc(lastCompleted.target_name)}</strong> · ${this._esc(this._fmtRelTime(lastCompleted.completed_at || lastCompleted.created_at))}`
          : 'Showing <strong>Last Scan</strong> · No completed scans yet')
        : `Showing <strong>Overall</strong> · Latest completed scan across <strong>${Number(kpis.targets_scanned || 0)}</strong> target${Number(kpis.targets_scanned || 0) === 1 ? '' : 's'}`;

      let statusPillClass = 'offline';
      let statusPillText = '🔴 Scanner Offline';
      if (this._loading && !this._data) {
        statusPillClass = 'warn';
        statusPillText = '⏳ Connecting…';
      } else if (sc.online && sc.api_key_configured && d.scans_ok !== false) {
        statusPillClass = 'online';
        statusPillText = '🟢 Online · Air-Gapped LXC 105';
      } else if (sc.online && !sc.api_key_configured) {
        statusPillClass = 'warn';
        statusPillText = '🔑 API Key Required';
      } else if (sc.online && d.scans_error) {
        statusPillClass = 'warn';
        statusPillText = '⚠️ Auth Error';
      }

      const callouts = [];
      if (this._error) {
        callouts.push(`<div class="callout err"><span>❌ ${this._esc(this._error)}</span><button type="button" class="btn sm" data-action="refresh">Retry</button></div>`);
      } else if (d.scanner && !sc.api_key_configured) {
        callouts.push(`
          <div class="callout warn">
            <span>🔑 <strong>API key not configured yet.</strong> Add <code>sec_scanner_api_key</code> to <code>/config/secrets.yaml</code> to run scans and load reports.</span>
            <button type="button" class="btn sm primary" data-action="open-config">Configure API Key</button>
          </div>
        `);
      } else if (d.scanner && !sc.online) {
        callouts.push(`
          <div class="callout err">
            <span>🔴 Cannot reach <code>${this._esc(sc.url || 'sec-scanner')}</code>: ${this._esc(sc.health_error || 'connection failed')}</span>
            <button type="button" class="btn sm" data-action="open-config">Check Config</button>
          </div>
        `);
      } else if (d.scans_error) {
        callouts.push(`
          <div class="callout warn">
            <span>⚠️ Scanner is online, but authenticated request failed: ${this._esc(d.scans_error)}</span>
            <button type="button" class="btn sm primary" data-action="open-config">Update API Key</button>
          </div>
        `);
      }

      if (activeJobsList.length > 0) {
        const names = activeJobsList.map((j) => `${j.target_name} (${j.status})`).join(', ');
        callouts.push(`
          <div class="callout live">
            <span>⏳ <strong>${activeJobsList.length} scan${activeJobsList.length === 1 ? '' : 's'} running:</strong> ${this._esc(names)}</span>
            <button type="button" class="btn sm" data-open-report="${this._esc(activeJobsList[0].job_id)}">Watch Live →</button>
          </div>
        `);
      }

      const sqRunnerJobs = Array.isArray(d.sonarqube && d.sonarqube.runner_jobs)
        ? d.sonarqube.runner_jobs
        : (Array.isArray(this._sonarData && this._sonarData.runner_jobs) ? this._sonarData.runner_jobs : []);
      const activeSonarJobs = sqRunnerJobs.filter((j) => this._isActiveStatus(j.status));
      if (activeSonarJobs.length > 0) {
        const sNames = activeSonarJobs.map((j) => `${j.project_key} (${j.status})`).join(', ');
        callouts.push(`
          <div class="callout live">
            <span>🧬 <strong>SonarQube analysis running:</strong> ${this._esc(sNames)}</span>
            <button type="button" class="btn sm" data-tab="sonarqube">View Code Quality →</button>
          </div>
        `);
      }

      const trStatus = d.test_results || {};
      const testsActive = Boolean(this._testRunning || trStatus.running || (this._testData && this._testData.running));
      if (testsActive) {
        callouts.push(`
          <div class="callout live">
            <span>🧪 <strong>Unit tests running:</strong> Generating fresh <code>coverage.xml</code> prior to SonarQube…</span>
            <button type="button" class="btn sm" data-tab="tests">View Test Results →</button>
          </div>
        `);
      }

      let tabContent = '';
      if (this._activeTab === 'launch') tabContent = this._renderLaunchTab();
      else if (this._activeTab === 'history') tabContent = this._renderHistoryTab();
      else if (this._activeTab === 'sonarqube') tabContent = this._renderSonarQubeTab();
      else if (this._activeTab === 'tests') tabContent = this._renderTestResultsTab();
      else tabContent = this._renderReportTab();

      const isRestricted = this._isHubRestricted();
      const sqServer = (this._sonarData && this._sonarData.server) || (d && d.sonarqube) || {};
      const sqRunner = (d && d.sonarqube && d.sonarqube.runner) || (this._sonarData && this._sonarData.runner) || {};
      const sqUrl = this._stripTrailingSlashes(sqServer.url || '');
      let sqPillClass = 'offline';
      let sqPillText = '🔴 Offline';
      if (this._sonarLoading && !this._sonarData && !d.sonarqube) {
        sqPillClass = 'warn';
        sqPillText = '⏳ Connecting…';
      } else if (sqServer.online && sqServer.api_key_configured) {
        sqPillClass = 'online';
        sqPillText = `🟢 Online${sqServer.version ? ' · v' + sqServer.version.split('.').slice(0, 2).join('.') : ''}`;
      } else if (sqServer.online && !sqServer.api_key_configured) {
        sqPillClass = 'warn';
        sqPillText = '🔑 Token Needed';
      }
      const sqGate = this._sonarData && this._sonarData.summary && this._sonarData.summary.quality_gate;
      const sqProjectsCount = Array.isArray(this._sonarData && this._sonarData.projects) ? this._sonarData.projects.length : 0;

      root.innerHTML = `
        <div class="${isRestricted ? '' : 'hero-row'}">
          <div class="hero">
            <div class="hero-left">
              <div class="hero-title-row">
                <h2 class="hero-title">🛡️ Security Scanner</h2>
                <span class="status-pill ${statusPillClass}">${statusPillText}</span>
              </div>
              <div class="hero-sub">
                <span>${this._esc(sc.url || 'Configured via /config/.env')}</span>
                <span class="tool-chip-sm">🔑 Gitleaks</span>
                <span class="tool-chip-sm">🔎 Semgrep</span>
                <span class="tool-chip-sm">📐 Vacuum</span>
              </div>
            </div>
            <div class="hero-actions">
              <button type="button" class="btn sm" data-action="refresh">🔄 Refresh</button>
              <button type="button" class="btn sm" data-action="open-suppressions">🙈 Ignores (${this._getSuppressions().length})</button>
              <button type="button" class="btn sm" data-action="add-target">+ Target</button>
              <button type="button" class="btn sm" data-action="open-config">⚙️ Config</button>
            </div>
          </div>

          ${!isRestricted ? `
            <div class="hero">
              <div class="hero-left">
                <div class="hero-title-row">
                  <h2 class="hero-title">🧬 SonarQube</h2>
                  <span class="status-pill ${sqPillClass}">${this._esc(sqPillText)}</span>
                </div>
                <div class="hero-sub">
                  <span>${this._esc(sqUrl)}</span>
                  <span class="tool-chip-sm" style="${sqRunner.online ? 'border-color:rgba(52,211,153,0.45);color:#6ee7b7;' : 'border-color:rgba(148,163,184,0.3);color:#94a3b8;'}" title="${this._esc(sqRunner.online ? 'Local scanner runner ready (' + (sqRunner.engine || 'docker') + ')' : 'Install scripts/install_sonar_runner.sh on your SonarQube host to trigger SonarQube scans from HA')}">${sqRunner.online ? '🟢 Runner Ready' : '⚙️ Runner Offline'}</span>
                  ${sqGate && sqGate.label && sqGate.label !== 'NONE' ? `<span class="tool-chip-sm" style="cursor:pointer;" data-tab="sonarqube">Gate: ${this._esc(sqGate.label)}</span>` : ''}
                  ${sqProjectsCount > 0 ? `<span class="tool-chip-sm" style="cursor:pointer;" data-tab="sonarqube">${sqProjectsCount} project${sqProjectsCount === 1 ? '' : 's'}</span>` : ''}
                </div>
              </div>
              <div class="hero-actions">
                <button type="button" class="btn sm" data-action="refresh-sonar">🔄 Refresh</button>
                <a class="btn sm primary" href="${this._esc(sqUrl)}" target="_blank" rel="noopener noreferrer">↗ Open SonarQube</a>
              </div>
            </div>
          ` : ''}
        </div>

        ${callouts.join('')}

        <div class="kpi-section">
          <div class="kpi-bar">
            <div class="kpi-context">${kpiContextHtml}</div>
            <div class="scope-seg" role="group" aria-label="KPI summary scope">
              <button type="button" class="scope-btn ${isLastScope ? 'active' : ''}" data-kpi-scope="last_scan">🎯 Last Scan</button>
              <button type="button" class="scope-btn ${!isLastScope ? 'active' : ''}" data-kpi-scope="overall">📊 Overall</button>
            </div>
          </div>
          <div class="kpi-grid">
            <div class="${lastCardClass}" ${lastJobIdAttr}>
              <span class="kpi-lbl">Critical / High</span>
              <span class="kpi-val" style="color:${critHigh > 0 ? '#f87171' : '#34d399'};">${critHigh}</span>
              <span class="kpi-sub">C: ${Number(activeCounts.critical || 0)} · H: ${Number(activeCounts.high || 0)}</span>
            </div>
            <div class="${lastCardClass}" ${lastJobIdAttr}>
              <span class="kpi-lbl">${isLastScope ? 'Scan Findings' : 'Total Findings'}</span>
              <span class="kpi-val">${Number(activeCounts.total || 0)}</span>
              <span class="kpi-sub">M: ${Number(activeCounts.medium || 0)} · L: ${Number(activeCounts.low || 0)} · I: ${Number(activeCounts.info || 0)}</span>
            </div>
            ${isLastScope ? `
              <div class="${lastCardClass}" ${lastJobIdAttr}>
                <span class="kpi-lbl">Last Target</span>
                <span class="kpi-val sm-val" title="${this._esc(lastCompleted ? lastCompleted.target_name : '—')}">${this._esc(lastCompleted ? lastCompleted.target_name : '—')}</span>
                <span class="kpi-sub">${lastCompleted ? `${lastCompleted.duration_sec != null ? this._fmtDuration(lastCompleted.duration_sec) + ' · ' : ''}${this._fmtRelTime(lastCompleted.completed_at || lastCompleted.created_at)}` : 'Run a scan to begin'}</span>
              </div>
            ` : `
              <div class="kpi">
                <span class="kpi-lbl">Clean Targets</span>
                <span class="kpi-val" style="color:#34d399;">${Number(kpis.clean_targets || 0)} / ${Number(kpis.targets_scanned || 0)}</span>
                <span class="kpi-sub">Latest scan per target</span>
              </div>
            `}
            <div class="kpi">
              <span class="kpi-lbl">Active Jobs</span>
              <span class="kpi-val" style="color:${(activeJobsList.length + activeSonarJobs.length) > 0 ? '#38bdf8' : '#f8fafc'};">${activeJobsList.length + activeSonarJobs.length}</span>
              <span class="kpi-sub">${(activeJobsList.length + activeSonarJobs.length) > 0 ? 'Auto-polling (2.5s)' : 'Idle (--network none)'}</span>
            </div>
            <div class="kpi">
              <span class="kpi-lbl">Scan History</span>
              <span class="kpi-val">${scans.length + sqRunnerJobs.length}</span>
              <span class="kpi-sub">${isLastScope ? `Clean targets: ${Number(kpis.clean_targets || 0)}/${Number(kpis.targets_scanned || 0)}` : `Last: ${this._esc(this._fmtRelTime(kpis.last_scan_at))}`}</span>
            </div>
          </div>
        </div>

        <div class="tabs" role="tablist">
          <button type="button" class="tab-btn ${this._activeTab === 'launch' ? 'active' : ''}" data-tab="launch">🚀 Scan & Targets</button>
          <button type="button" class="tab-btn ${this._activeTab === 'history' ? 'active' : ''}" data-tab="history">📋 History <span class="tab-badge">${scans.length + sqRunnerJobs.length}</span></button>
          <button type="button" class="tab-btn ${this._activeTab === 'report' ? 'active' : ''}" data-tab="report">🔍 Report Inspector</button>
          ${!isRestricted ? `<button type="button" class="tab-btn ${this._activeTab === 'sonarqube' ? 'active' : ''}" data-tab="sonarqube">🧬 Code Quality${sqGate && sqGate.label && sqGate.label !== 'NONE' ? ` <span class="tab-badge">${this._esc(sqGate.label)}</span>` : ''}</button>` : ''}
          ${!isRestricted ? (() => {
            const lt = (this._testData && this._testData.latest) || trStatus.latest_summary || null;
            let tBadge = '';
            if (testsActive) {
              tBadge = ` <span class="tab-badge">⏳</span>`;
            } else if (lt && lt.counts) {
              const failedCnt = Number(lt.counts.failed || 0) + Number(lt.counts.errors || 0);
              const pct = Number((lt.coverage && lt.coverage.percent) || 0).toFixed(0);
              tBadge = failedCnt > 0
                ? ` <span class="tab-badge" style="color:#fca5a5;">${failedCnt} Fail</span>`
                : ` <span class="tab-badge">${Number(lt.counts.passed || 0)}/${Number(lt.counts.total || 0)} · ${pct}%</span>`;
            }
            return `<button type="button" class="tab-btn ${this._activeTab === 'tests' ? 'active' : ''}" data-tab="tests">🧪 Test Results${tBadge}</button>`;
          })() : ''}
        </div>

        ${tabContent}
      `;

      this._bindEvents(root);

      // Restore input focus if user was typing in search box
      if (activeId) {
        const restored = this.shadowRoot.getElementById(activeId);
        if (restored && typeof restored.focus === 'function') {
          restored.focus();
          if (selStart !== null && typeof restored.setSelectionRange === 'function') {
            try { restored.setSelectionRange(selStart, selStart); } catch (_) {}
          }
        }
      }
    }

    // === Event Binding ===

    // Attaches click, filter, drag-and-drop upload, and modal handlers to the freshly rendered #sec-root subtree.
    _bindEvents(root) {
      root.querySelectorAll('[data-kpi-scope]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const scope = btn.getAttribute('data-kpi-scope') === 'overall' ? 'overall' : 'last_scan';
          if (this._kpiScope === scope) return;
          this._kpiScope = scope;
          try {
            window.localStorage.setItem('hub_sec_kpi_scope_v1', scope);
          } catch (_) {}
          this._updateUI();
        });
      });

      root.querySelectorAll('[data-tab]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const next = btn.getAttribute('data-tab');
          if (!next) return;
          this._activeTab = next;
          if (next === 'report') {
            const scans = (this._data && Array.isArray(this._data.scans)) ? this._data.scans : [];
            const newest = scans[0];
            this._userSelectedJob = false;
            if (newest && newest.job_id) {
              this._selectedJobId = newest.job_id;
            }
            if (this._selectedJobId && (!this._reportData || this._reportData.scan.job_id !== this._selectedJobId)) {
              void this._fetchReport(this._selectedJobId, true);
              return;
            }
          } else if (next === 'sonarqube' && !this._sonarData) {
            void this._fetchSonarStatus(true);
            return;
          } else if (next === 'tests' && (!this._testData || !this._testData.latest)) {
            void this._fetchTestResults(true);
            return;
          }
          this._updateUI();
        });
      });

      root.querySelectorAll('[data-action]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const act = btn.getAttribute('data-action');
          if (act === 'refresh') void this._fetchStatus(false);
          else if (act === 'refresh-sonar') void this._fetchSonarStatus(false);
          else if (act === 'refresh-tests') void this._fetchTestResults(true);
          else if (act === 'run-unit-tests') void this._runUnitTests(false);
          else if (act === 'copy-test-failures') {
            const allT = (this._testData && this._testData.latest && Array.isArray(this._testData.latest.tests))
              ? this._testData.latest.tests
              : [];
            const fails = allT.filter((t) => t.status === 'failed' || t.status === 'error');
            if (fails.length) {
              void this._copyText(
                this._formatTestFailuresPrompt(fails),
                `🤖 Copied ${fails.length} failing test${fails.length === 1 ? '' : 's'} for Antigravity!`
              );
            }
          }
          else if (act === 'new-sonar-project') this._openNewSonarProjectModal();
          else if (act === 'open-sonar-ncloc') void this._openSonarNclocModal();
          else if (act === 'copy-sonar-bulk') {
            const list = this._renderedSonarIssues || [];
            if (list.length) {
              void this._copyText(
                this._formatBulkSonarIssuesPrompt(list),
                `🤖 Copied ${list.length} SonarQube issue${list.length === 1 ? '' : 's'} for Antigravity!`
              );
            }
          }
          else if (act === 'open-config') this._openConfigModal();
          else if (act === 'open-suppressions') this._openSuppressionsModal();
          else if (act === 'add-target') this._openAddTargetModal();
          else if (act === 'clear-upload') {
            this._uploadFile = null;
            this._uploadTargetName = '';
            this._updateUI();
          } else if (act === 'submit-upload') {
            void this._submitUploadedFile();
          } else if (act === 'reload-report') {
            void this._fetchReport(this._selectedJobId, true);
          } else if (act === 'copy-fix-prompt') {
            void this._copyFixPrompt(this._selectedJobId, this._hasActiveFindingFilters(this._selectedJobId));
          } else if (act === 'open-export') {
            void this._openExportModal(this._selectedJobId);
          } else if (act === 'toggle-new-only') {
            this._findingNewOnly = !this._findingNewOnly;
            this._updateUI();
          } else if (act === 'toggle-suppressed-findings') {
            this._showSuppressedFindings = !this._showSuppressedFindings;
            this._updateUI();
          } else if (act === 'toggle-suppressed-sonar') {
            this._showSuppressedSonar = !this._showSuppressedSonar;
            this._updateUI();
          } else if (act === 'show-more-findings') {
            this._findingLimit += 80;
            this._updateUI();
          } else if (act === 'sq-show-more') {
            this._sonarDisplayLimit = (this._sonarDisplayLimit || 60) + 100;
            this._updateUI();
          } else if (act === 'sq-show-all') {
            this._sonarDisplayLimit = Math.max(2000, (this._renderedSonarIssues || []).length);
            this._updateUI();
          }
        });
      });

      root.querySelectorAll('[data-toggle-tool]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const tid = btn.getAttribute('data-toggle-tool');
          const tool = btn.getAttribute('data-tool');
          const target = ((this._data && this._data.targets) || []).find((t) => t.id === tid);
          if (!target || !tool) return;
          const set = this._getToolsForTarget(target);
          if (set.has(tool)) {
            if (set.size > 1) set.delete(tool);
          } else {
            set.add(tool);
          }
          this._updateUI();
        });
      });

      root.querySelectorAll('[data-run-target]').forEach((btn) => {
        btn.addEventListener('click', () => {
          void this._triggerTargetScan(btn.getAttribute('data-run-target'));
        });
      });

      root.querySelectorAll('[data-del-target]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._deleteCustomTarget(btn.getAttribute('data-del-target'), btn.getAttribute('data-del-name'));
        });
      });

      root.querySelectorAll('[data-open-report]').forEach((el) => {
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          this._userSelectedJob = true;
          this._openReport(el.getAttribute('data-open-report'), true);
        });
      });

      root.querySelectorAll('[data-export-job]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          void this._openExportModal(btn.getAttribute('data-export-job'));
        });
      });

      root.querySelectorAll('[data-open-sonar-project]').forEach((el) => {
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          const pKey = el.getAttribute('data-open-sonar-project') || '';
          this._activeTab = 'sonarqube';
          if (pKey && pKey !== this._sonarProjectKey) {
            void this._selectSonarProject(pKey);
          } else {
            void this._fetchSonarStatus(false, pKey || this._sonarProjectKey);
          }
        });
      });

      root.querySelectorAll('[data-sonar-log-idx]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const idx = Number(btn.getAttribute('data-sonar-log-idx'));
          const job = this._renderedHistoryItems && this._renderedHistoryItems[idx];
          if (job) this._openSonarJobLogModal(job);
        });
      });

      // Upload dropzone & controls
      const dz = root.querySelector('#sec-dropzone');
      const fileInput = root.querySelector('#sec-file-input');
      const applySelectedFile = (f) => {
        if (!f) return;
        this._uploadFile = f;
        if (!this._uploadTargetName) {
          this._uploadTargetName = f.name.replace(/\.[^.]+$/, '');
        }
        const lower = f.name.toLowerCase();
        if (lower.endsWith('.json') || lower.endsWith('.yaml') || lower.endsWith('.yml')) {
          this._uploadTools = new Set(['vacuum']);
        }
        this._updateUI();
      };
      if (dz && fileInput) {
        dz.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', () => {
          if (fileInput.files && fileInput.files[0]) applySelectedFile(fileInput.files[0]);
        });
        dz.addEventListener('dragover', (e) => {
          e.preventDefault();
          if (!this._dragActive) {
            this._dragActive = true;
            dz.classList.add('drag');
          }
        });
        dz.addEventListener('dragleave', () => {
          this._dragActive = false;
          dz.classList.remove('drag');
        });
        dz.addEventListener('drop', (e) => {
          e.preventDefault();
          this._dragActive = false;
          dz.classList.remove('drag');
          if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
            applySelectedFile(e.dataTransfer.files[0]);
          }
        });
      }

      const upName = root.querySelector('#sec-upload-name');
      if (upName) {
        upName.addEventListener('input', () => {
          this._uploadTargetName = upName.value;
        });
      }

      root.querySelectorAll('[data-upload-tool]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const tool = btn.getAttribute('data-upload-tool');
          if (!tool) return;
          if (this._uploadTools.has(tool)) {
            if (this._uploadTools.size > 1) this._uploadTools.delete(tool);
          } else {
            this._uploadTools.add(tool);
          }
          this._updateUI();
        });
      });

      // History filters
      const histSearch = root.querySelector('#sec-hist-search');
      if (histSearch) {
        histSearch.addEventListener('input', () => {
          this._historyQuery = histSearch.value;
          this._updateUI();
        });
      }
      root.querySelectorAll('[data-hist-status]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this._historyStatus = btn.getAttribute('data-hist-status') || 'all';
          this._updateUI();
        });
      });

      // Report selector & filters
      const scanSel = root.querySelector('#sec-scan-select');
      if (scanSel) {
        scanSel.addEventListener('change', () => {
          const scans = (this._data && Array.isArray(this._data.scans)) ? this._data.scans : [];
          this._userSelectedJob = Boolean(scans[0] && scanSel.value !== scans[0].job_id);
          this._openReport(scanSel.value, false);
        });
      }
      const findSearch = root.querySelector('#sec-find-search');
      if (findSearch) {
        findSearch.addEventListener('input', () => {
          this._findingQuery = findSearch.value;
          this._findingLimit = 80;
          this._updateUI();
        });
      }
      root.querySelectorAll('[data-sev-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const sev = btn.getAttribute('data-sev-filter') || 'all';
          this._findingSev = (this._findingSev === sev && sev !== 'all') ? 'all' : sev;
          this._findingLimit = 80;
          this._updateUI();
        });
      });
      root.querySelectorAll('[data-tool-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this._findingTool = btn.getAttribute('data-tool-filter') || 'all';
          this._findingLimit = 80;
          this._updateUI();
        });
      });
      root.querySelectorAll('[data-finding-idx]').forEach((card) => {
        card.addEventListener('click', () => {
          const idx = Number(card.getAttribute('data-finding-idx'));
          const f = this._renderedFindings && this._renderedFindings[idx];
          if (f) this._openFindingModal(f);
        });
      });

      // SonarQube issue filters
      const sqSearch = root.querySelector('#sq-issue-search');
      if (sqSearch) {
        sqSearch.addEventListener('input', () => {
          this._sonarQuery = sqSearch.value;
          this._sonarDisplayLimit = 60;
          this._updateUI();
        });
      }
      root.querySelectorAll('[data-sq-sev]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this._sonarSevFilter = btn.getAttribute('data-sq-sev') || 'all';
          this._sonarDisplayLimit = 60;
          this._updateUI();
        });
      });
      root.querySelectorAll('[data-sq-type]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this._sonarTypeFilter = btn.getAttribute('data-sq-type') || 'all';
          this._sonarDisplayLimit = 60;
          this._updateUI();
        });
      });
      root.querySelectorAll('[data-sq-copy-idx]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const idx = Number(btn.getAttribute('data-sq-copy-idx'));
          const issue = this._renderedSonarIssues && this._renderedSonarIssues[idx];
          if (issue) {
            void this._copyText(
              this._formatSingleSonarIssuePrompt(issue),
              `🤖 Copied ${issue.rule || 'issue'} for Antigravity!`
            );
          }
        });
      });

      root.querySelectorAll('[data-sq-issue-idx]').forEach((el) => {
        el.addEventListener('click', () => {
          const idx = Number(el.getAttribute('data-sq-issue-idx'));
          const issue = this._renderedSonarIssues && this._renderedSonarIssues[idx];
          if (issue) this._openSonarIssueModal(issue);
        });
      });

      // Unit Test Results sub-tabs, filters & detail modal
      root.querySelectorAll('[data-test-subtab]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this._testSubTab = btn.getAttribute('data-test-subtab') || 'modules';
          this._updateUI();
        });
      });
      const testSearch = root.querySelector('#sec-test-search');
      if (testSearch) {
        testSearch.addEventListener('input', () => {
          this._testQuery = testSearch.value;
          this._updateUI();
        });
      }
      root.querySelectorAll('[data-test-status]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this._testStatusFilter = btn.getAttribute('data-test-status') || 'all';
          this._updateUI();
        });
      });
      root.querySelectorAll('[data-test-idx]').forEach((el) => {
        el.addEventListener('click', () => {
          const idx = Number(el.getAttribute('data-test-idx'));
          const rec = this._renderedTestItems && this._renderedTestItems[idx];
          if (rec) this._openTestDetailModal(rec);
        });
      });
    }
  }

  // === Card Registration & Live Hot-Upgrade Hook ===
  window.HubCore.registerCard(
    'unified-security-hub',
    UnifiedSecurityHub,
    SECURITY_HUB_VER,
    {
      name: 'Unified Security Scanner Hub',
      description: 'Security Scanner, Unit Tests, and SonarQube quality console.',
    },
    (el) => {
      el._version = SECURITY_HUB_VER;
      el._userSelectedJob = false;
      el._selectedJobId = '';
      el._targetTools = {};
      if (el._testSubTab === undefined) el._testSubTab = 'modules';
      if (el._testQuery === undefined) el._testQuery = '';
      if (el._testStatusFilter === undefined) el._testStatusFilter = 'all';
      if (el._sonarDisplayLimit === undefined) el._sonarDisplayLimit = 60;
      if (!Array.isArray(el._renderedTestItems)) el._renderedTestItems = [];
      if (typeof el._renderSkeleton === 'function') {
        el._renderSkeleton();
        el._initialized = true;
      }
      if (typeof el._fetchStatus === 'function') void el._fetchStatus(false);
      if (typeof el._fetchSonarStatus === 'function') void el._fetchSonarStatus(false);
      if (typeof el._fetchTestResults === 'function') void el._fetchTestResults(false);
    }
  );
})();
