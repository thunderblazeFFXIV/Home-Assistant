/**
 * Unified Calendar Hub Dashboard (custom:unified-calendar-hub) — v11
 * Home Hub — Modern Multi-Calendar Month / Week / Agenda & Quick-Add Hub
 *
 * Features:
 *   - Supports all Home Assistant Google Calendars (Family, Household, School,
 *     Birthdays, Holidays in United States) with matching colors via HubCalendar
 *   - Month (desktop split grid + day inspector; mobile compact grid + day panel),
 *     Week (7-day column view), and Agenda (chronological 30-day feed)
 *   - Multi-select calendar visibility toggles + live text search
 *   - Event detail modal + Create New Event modal via centralized <hub-modal>
 *   - Backend Google Calendar reload/prune via `action=calendar_sync`, HA WS
 *     `calendar.get_events` (with REST fallback), and HubCardBase / HubUI / HubCore
 *   - Full integration with HubCore and ha-seasonal-themes.js
 */

class UnifiedCalendarHub extends (window.HubCardBase || HTMLElement) {
  // === Lifecycle & Auto-Refresh Timer ===

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._hass = null;
    this._config = {};
    this._calendarHubVersion = 11;
    this._initialized = false;

    const now = new Date();
    this._today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    this._viewMode = 'month'; // 'month' | 'week' | 'agenda'
    this._cursorDate = new Date(this._today); // anchor month or week start
    this._selectedDate = new Date(this._today);
    this._hiddenCals = new Set();
    this._searchQuery = '';
    this._rawEvents = [];
    this._loading = false;
    this._error = '';
    this._lastFetchKey = '';
    this._refreshTimer = null;
    this._detailEvent = null;
    this._createOpen = false;
    this._createBusy = false;
    this._createError = '';

    // Restore view mode and per-calendar visibility toggles across tab switches.
    try {
      const savedMode = window.sessionStorage.getItem('hub_cal_mode');
      if (savedMode && ['month', 'week', 'agenda'].includes(savedMode)) this._viewMode = savedMode;
      const savedHidden = window.sessionStorage.getItem('hub_cal_hidden');
      if (savedHidden) {
        const arr = JSON.parse(savedHidden);
        if (Array.isArray(arr)) this._hiddenCals = new Set(arr);
      }
    } catch (_) {}
  }

  setConfig(config) {
    this._config = config || {};
  }

  getCardSize() {
    return 12;
  }

  connectedCallback() {
    this._installPullToRefreshBlocker();
    if (!this._initialized) {
      this._renderSkeleton();
      this._initialized = true;
    }
    this._ensureRefreshTimer();
    if (this._hass) {
      this._renderAll();
      void this._fetchEvents(false);
    }
  }

  disconnectedCallback() {
    if (this._refreshTimer) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = null;
    }
    this._detailEvent = null;
    this._createOpen = false;
    this._closePortals(['cal-detail', 'cal-create']);
  }

  set hass(hass) {
    const firstHass = !this._hass;
    this._hass = hass;
    if (!this._initialized) {
      this._renderSkeleton();
      this._initialized = true;
    }
    if (firstHass || !this._lastFetchKey) {
      this._ensureRefreshTimer();
      this._renderAll();
      void this._fetchEvents(false);
    }
  }

  // Poll every 5 minutes, skipping refreshes while the Create Event modal is open.
  _ensureRefreshTimer() {
    if (this._refreshTimer) return;
    this._refreshTimer = setInterval(() => {
      if (this._hass && !this._createOpen) {
        void this._fetchEvents(true);
      }
    }, 5 * 60 * 1000);
  }

  // === Calendar Discovery, Date Math & Event Fetching ===

  _getCalendarMeta(entityId) {
    if (window.HubCalendar && typeof window.HubCalendar.meta === 'function') {
      return window.HubCalendar.meta(entityId, this._hass);
    }
    const primaryCal = (window.HubProfile && window.HubProfile.getHousehold('primary_calendar_entity')) || '';
    if (primaryCal && entityId === primaryCal) {
      const lbl = (window.HubProfile && window.HubProfile.getHousehold('primary_calendar_label')) || 'Family';
      return { label: lbl, short: lbl, color: '#0ea5e9', priority: 1, writable: true };
    }
    if (entityId === 'calendar.household') {
      return { label: 'Household', short: 'Household', color: '#f97316', priority: 2, writable: true };
    }
    if (entityId === 'calendar.school') {
      return { label: 'School', short: 'School', color: '#c084fc', priority: 3, writable: true };
    }
    if (entityId === 'calendar.birthdays') {
      return { label: 'Birthdays', short: 'Birthdays', color: '#34d399', priority: 4, writable: false };
    }
    if (entityId === 'calendar.holidays_in_united_states') {
      return { label: 'Holidays', short: 'Holidays', color: '#22c55e', priority: 5, writable: false };
    }
    const st = this._hass && this._hass.states ? this._hass.states[entityId] : null;
    const raw = (st && st.attributes && st.attributes.friendly_name) || entityId.replace(/^calendar\./, '').replace(/_/g, ' ');
    const clean = raw.split('@')[0].trim() || 'Calendar';
    return { label: clean, short: clean, color: '#fbbf24', priority: 6, writable: true };
  }

  // Discover active HA calendar entities, sort by display priority, and prune
  // any stale entity IDs from the hidden-calendars filter set.
  _getCalendarEntities() {
    if (!this._hass || !this._hass.states) return [];
    const isIncl = (id) => (
      window.HubCalendar && typeof window.HubCalendar.isIncluded === 'function'
        ? window.HubCalendar.isIncluded(id)
        : (id.startsWith('calendar.') && id !== 'calendar.working_location')
    );
    const ids = Object.keys(this._hass.states).filter((id) => {
      if (!isIncl(id)) return false;
      const st = this._hass.states[id];
      return st && st.state !== 'unavailable' && st.state !== 'unknown';
    });
    ids.sort((a, b) => this._getCalendarMeta(a).priority - this._getCalendarMeta(b).priority);
    const validSet = new Set(ids);
    for (const hid of Array.from(this._hiddenCals)) {
      if (!validSet.has(hid)) this._hiddenCals.delete(hid);
    }
    return ids;
  }

  // Trigger backend Google Calendar sync/prune before forcing a fresh event fetch.
  async _syncGoogleCalendarsAndFetch() {
    this._loading = true;
    this._renderToolbar();
    try {
      await fetch('/api/home_hub/status?action=calendar_sync&do_reload=1&enable=1&prune=1', { cache: 'no-store' });
    } catch (_) {}
    this._loading = false;
    await this._fetchEvents(true);
  }

  _dateKey(dt) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  }

  _fmtLocalIso(dt) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
  }

  // Parse date-only YYYY-MM-DD values as local midnight rather than UTC so
  // all-day events do not shift backward a day in negative UTC offsets.
  _parseCalDate(rawVal) {
    if (!rawVal) return { date: null, isAllDay: false };
    let val = rawVal;
    if (typeof rawVal === 'object') {
      if (rawVal.dateTime) val = rawVal.dateTime;
      else if (rawVal.date) val = rawVal.date;
      else return { date: null, isAllDay: false };
    }
    const s = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      const [y, m, d] = s.split('-').map(Number);
      return { date: new Date(y, m - 1, d, 0, 0, 0, 0), isAllDay: true };
    }
    const parsed = new Date(s);
    if (Number.isNaN(parsed.getTime())) return { date: null, isAllDay: false };
    return { date: parsed, isAllDay: false };
  }

  // Compute a padded fetch window around the active view so leading/trailing
  // grid cells and multi-day events spanning boundaries load without gaps.
  _getFetchWindow() {
    const y = this._cursorDate.getFullYear();
    const m = this._cursorDate.getMonth();
    if (this._viewMode === 'month') {
      // Full 6-week visible grid (with 7-day buffer on both sides)
      const firstOfMonth = new Date(y, m, 1, 0, 0, 0, 0);
      const start = new Date(firstOfMonth.getTime() - (firstOfMonth.getDay() + 1) * 86400000);
      const end = new Date(start.getTime() + 45 * 86400000);
      return { start, end };
    }
    if (this._viewMode === 'week') {
      const weekStart = new Date(this._cursorDate.getFullYear(), this._cursorDate.getMonth(), this._cursorDate.getDate() - this._cursorDate.getDay(), 0, 0, 0, 0);
      const start = new Date(weekStart.getTime() - 86400000);
      const end = new Date(weekStart.getTime() + 8 * 86400000);
      return { start, end };
    }
    // Agenda: from start of cursorDate through +45 days
    const start = new Date(this._cursorDate.getFullYear(), this._cursorDate.getMonth(), this._cursorDate.getDate(), 0, 0, 0, 0);
    const end = new Date(start.getTime() + 45 * 86400000);
    return { start, end };
  }

  // Fetch events for the active window via HubCalendar.fetchRange, falling back
  // to HA WS `calendar.get_events` and per-calendar REST API if needed.
  async _fetchEvents(force = false) {
    if (!this._hass) return;
    const calIds = this._getCalendarEntities();
    if (!calIds.length) {
      this._rawEvents = [];
      this._renderAll();
      return;
    }

    const { start, end } = this._getFetchWindow();
    const fetchKey = `${this._viewMode}|${this._dateKey(start)}|${this._dateKey(end)}|${calIds.join(',')}`;
    if (!force && fetchKey === this._lastFetchKey && this._rawEvents.length) {
      return;
    }

    this._loading = true;
    this._error = '';
    this._renderToolbar();

    const startLocal = this._fmtLocalIso(start);
    const endLocal = this._fmtLocalIso(end);
    const startIso = start.toISOString();
    const endIso = end.toISOString();

    try {
      if (window.HubCalendar && typeof window.HubCalendar.fetchRange === 'function') {
        this._rawEvents = await window.HubCalendar.fetchRange(this._hass, start, end, calIds);
        this._lastFetchKey = fetchKey;
      } else {
        const rawByCal = {};
        let wsOk = false;
        try {
          const wsRes = await this._hass.callWS({
            type: 'call_service',
            domain: 'calendar',
            service: 'get_events',
            service_data: {
              entity_id: calIds,
              start_date_time: startLocal,
              end_date_time: endLocal,
            },
            return_response: true,
          });
          const resp = wsRes && wsRes.response ? wsRes.response : wsRes;
          if (resp && typeof resp === 'object') {
            for (const cid of calIds) {
              if (resp[cid] && Array.isArray(resp[cid].events)) {
                rawByCal[cid] = resp[cid].events;
                wsOk = true;
              }
            }
          }
        } catch (_) {
          wsOk = false;
        }

        if (!wsOk) {
          await Promise.all(calIds.map(async (cid) => {
            try {
              const arr = await this._hass.callApi(
                'GET',
                `calendars/${encodeURIComponent(cid)}?start=${encodeURIComponent(startIso)}&end=${encodeURIComponent(endIso)}`
              );
              if (Array.isArray(arr)) rawByCal[cid] = arr;
            } catch (_) {}
          }));
        }

        const parsed = [];
        for (const cid of calIds) {
          const meta = this._getCalendarMeta(cid);
          const list = rawByCal[cid] || [];
          for (const ev of list) {
            const st = this._parseCalDate(ev.start);
            const en = this._parseCalDate(ev.end);
            if (!st.date) continue;
            const endDate = en.date || new Date(st.date.getTime() + (st.isAllDay ? 86400000 : 3600000));
            parsed.push({
              uid: ev.uid || `${cid}_${st.date.getTime()}_${String(ev.summary || '')}`,
              entityId: cid,
              calLabel: meta.label,
              calShort: meta.short,
              calColor: meta.color,
              priority: meta.priority,
              summary: String(ev.summary || '(Untitled Event)').trim(),
              description: String(ev.description || '').trim(),
              location: String(ev.location || '').trim(),
              startDate: st.date,
              endDate,
              isAllDay: st.isAllDay,
            });
          }
        }

        parsed.sort((a, b) => {
          if (a.startDate.getTime() !== b.startDate.getTime()) return a.startDate.getTime() - b.startDate.getTime();
          if (a.isAllDay !== b.isAllDay) return a.isAllDay ? -1 : 1;
          return a.priority - b.priority;
        });

        this._rawEvents = parsed;
        this._lastFetchKey = fetchKey;
      }
    } catch (err) {
      this._error = 'Failed to fetch calendar events';
    } finally {
      this._loading = false;
      this._renderAll();
    }
  }

  // === Filtering, Deduplication & Navigation ===

  // Apply hidden-calendar and search filters, then deduplicate identical events
  // mirrored across multiple enabled calendars (same title + start timestamp).
  _getFilteredEvents() {
    const q = this._searchQuery.trim().toLowerCase();
    const list = this._rawEvents.filter((ev) => {
      if (this._hiddenCals.has(ev.entityId)) return false;
      if (q) {
        const hay = `${ev.summary} ${ev.location} ${ev.description} ${ev.calLabel}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    // Deduplicate identical summary + start when multiple calendars are enabled
    const enabledCount = this._getCalendarEntities().filter((c) => !this._hiddenCals.has(c)).length;
    if (enabledCount <= 1) return list;
    const deduped = [];
    const seen = new Set();
    for (const ev of list) {
      const key = `${ev.summary.toLowerCase()}|${ev.isAllDay ? this._dateKey(ev.startDate) : ev.startDate.getTime()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(ev);
    }
    return deduped;
  }

  // Return events overlapping [dayStart, dayEnd), including zero-duration events.
  _eventsForDay(dayDate, events) {
    const dayStart = new Date(dayDate.getFullYear(), dayDate.getMonth(), dayDate.getDate(), 0, 0, 0, 0);
    const dayEnd = new Date(dayStart.getTime() + 86400000);
    return events.filter((ev) => {
      if (ev.isAllDay) {
        return ev.startDate < dayEnd && ev.endDate > dayStart;
      }
      if (ev.endDate.getTime() === ev.startDate.getTime()) {
        return ev.startDate >= dayStart && ev.startDate < dayEnd;
      }
      return ev.startDate < dayEnd && ev.endDate > dayStart;
    });
  }

  _fmtTimeRange(ev) {
    if (ev.isAllDay) {
      const span = Math.round((ev.endDate.getTime() - ev.startDate.getTime()) / 86400000);
      if (span > 1) {
        const lastInc = new Date(ev.endDate.getTime() - 86400000);
        return `All Day · thru ${lastInc.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
      }
      return 'All Day';
    }
    const fmt = (d) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return `${fmt(ev.startDate)} – ${fmt(ev.endDate)}`;
  }

  _fmtShortTime(ev) {
    if (ev.isAllDay) return '';
    return ev.startDate.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }).replace(':00 ', '').replace(' ', '').toLowerCase();
  }

  _setViewMode(mode) {
    if (this._viewMode === mode) return;
    this._viewMode = mode;
    try { window.sessionStorage.setItem('hub_cal_mode', mode); } catch (_) {}
    this._renderAll();
    void this._fetchEvents(false);
  }

  _stepRange(dir) {
    const d = new Date(this._cursorDate);
    if (this._viewMode === 'month') {
      this._cursorDate = new Date(d.getFullYear(), d.getMonth() + dir, 1, 0, 0, 0, 0);
      this._selectedDate = new Date(this._cursorDate);
    } else if (this._viewMode === 'week') {
      this._cursorDate = new Date(d.getFullYear(), d.getMonth(), d.getDate() + dir * 7, 0, 0, 0, 0);
      this._selectedDate = new Date(this._cursorDate);
    } else {
      this._cursorDate = new Date(d.getFullYear(), d.getMonth(), d.getDate() + dir * 14, 0, 0, 0, 0);
    }
    this._renderAll();
    void this._fetchEvents(false);
  }

  _jumpToday() {
    const now = new Date();
    this._today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    this._cursorDate = new Date(this._today);
    this._selectedDate = new Date(this._today);
    this._renderAll();
    void this._fetchEvents(false);
  }

  _toggleCalendarFilter(entityId) {
    if (entityId === '__all__') {
      this._hiddenCals.clear();
    } else if (this._hiddenCals.has(entityId)) {
      this._hiddenCals.delete(entityId);
    } else {
      this._hiddenCals.add(entityId);
    }
    try {
      window.sessionStorage.setItem('hub_cal_hidden', JSON.stringify(Array.from(this._hiddenCals)));
    } catch (_) {}
    this._renderAll();
  }

  _showToast(msg, tone = 'info') {
    if (window.HubCore && typeof window.HubCore.toast === 'function') {
      window.HubCore.toast(msg, { tone, duration: 3200 });
    }
  }

  // === Modals & Event Creation Workflow ===

  _openDetailModal(ev) {
    this._detailEvent = ev;
    this._renderDetailModal();
  }

  _closeDetailModal() {
    this._detailEvent = null;
    if (window.HubModal) {
      window.HubModal.closePortal('cal-detail', true);
    }
  }

  _openCreateModal(prefillDate = null) {
    const base = prefillDate ? new Date(prefillDate) : new Date(this._selectedDate || this._today);
    this._createOpen = true;
    this._createError = '';
    this._createBusy = false;
    this._renderCreateModal(base);
  }

  _closeCreateModal() {
    this._createOpen = false;
    this._createError = '';
    if (window.HubModal) {
      window.HubModal.closePortal('cal-create', true);
    }
  }

  // Validate Create Event modal inputs, adjust inclusive all-day end dates to
  // HA's exclusive format, and invoke `calendar.create_event`.
  async _submitCreateEvent(e, bodyEl = null) {
    e.preventDefault();
    if (this._createBusy || !this._hass) return;
    const root = bodyEl || (window.HubModal && window.HubModal.getPortal('cal-create').bodyEl) || this.shadowRoot;
    if (!root) return;
    const q = (id) => root.querySelector(`#${id}`);
    const entityId = q('evCalSelect').value;
    const summary = q('evSummary').value.trim();
    const allDay = q('evAllDay').checked;
    const startDateVal = q('evStartDate').value;
    const endDateVal = q('evEndDate').value || startDateVal;
    const startTimeVal = q('evStartTime').value || '09:00';
    const endTimeVal = q('evEndTime').value || '10:00';
    const location = q('evLocation').value.trim();
    const description = q('evDescription').value.trim();

    if (!summary) {
      this._createError = 'Please enter an event title.';
      q('createErr').textContent = this._createError;
      return;
    }
    if (!startDateVal) {
      this._createError = 'Please select a start date.';
      q('createErr').textContent = this._createError;
      return;
    }

    const svcData = {
      entity_id: entityId,
      summary,
    };
    if (location) svcData.location = location;
    if (description) svcData.description = description;

    if (allDay) {
      // HA calendar.create_event expects end_date to be exclusive (next day)
      const [ey, em, ed] = endDateVal.split('-').map(Number);
      const endExcl = new Date(ey, em - 1, ed + 1, 0, 0, 0, 0);
      svcData.start_date = startDateVal;
      svcData.end_date = this._dateKey(endExcl);
    } else {
      svcData.start_date_time = `${startDateVal} ${startTimeVal}:00`;
      svcData.end_date_time = `${endDateVal} ${endTimeVal}:00`;
    }

    this._createBusy = true;
    this._createError = '';
    q('createErr').textContent = '';
    const subBtn = q('createSubmitBtn');
    if (subBtn) {
      subBtn.disabled = true;
      subBtn.textContent = 'Saving…';
    }

    try {
      await this._hass.callService('calendar', 'create_event', svcData);
      this._closeCreateModal();
      this._showToast(`Added "${summary}" to ${this._getCalendarMeta(entityId).label}`, 'success');
      await this._fetchEvents(true);
    } catch (err) {
      this._createError = (err && err.message) ? err.message : 'Unable to create event.';
      q('createErr').textContent = this._createError;
    } finally {
      this._createBusy = false;
      if (subBtn) {
        subBtn.disabled = false;
        subBtn.textContent = 'Save Event';
      }
    }
  }

  // === Skeleton Layout & Scoped Styles ===

  _renderSkeleton() {
    this.shadowRoot.innerHTML = `
      <style>
        ${window.HubUI ? window.HubUI.BASE_CSS : ''}
        :host {
          min-height: 100vh;
          background: radial-gradient(circle at 18% 0%, #151f38 0%, #090d16 58%, #05080f 100%);
        }

        .cal-shell {
          max-width: 1320px;
          margin: 0 auto;
          padding: 14px 14px calc(28px + env(safe-area-inset-bottom, 0px));
          display: flex;
          flex-direction: column;
          gap: 12px;
        }

        /* Header / Toolbar Card */
        .cal-toolbar {
          background: linear-gradient(145deg, rgba(15, 23, 42, 0.88), rgba(15, 23, 42, 0.72));
          border: 1px solid rgba(148, 163, 184, 0.22);
          border-radius: 22px;
          padding: 14px 16px;
          display: flex;
          flex-direction: column;
          gap: 12px;
          backdrop-filter: blur(14px);
          box-shadow: 0 10px 30px rgba(2, 6, 23, 0.4);
        }
        .tb-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
        }
        .tb-left {
          display: flex;
          align-items: center;
          gap: 10px;
          flex-wrap: wrap;
        }
        .tb-heading {
          font-size: 21px;
          font-weight: 900;
          letter-spacing: -0.025em;
          color: #f8fafc;
          min-width: 170px;
        }
        .nav-group {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          background: rgba(2, 6, 23, 0.45);
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 12px;
          padding: 3px;
        }
        .nav-btn {
          border: none;
          background: transparent;
          color: #e2e8f0;
          font-size: 13px;
          font-weight: 800;
          padding: 6px 10px;
          border-radius: 9px;
          cursor: pointer;
          transition: background 0.15s ease;
        }
        .nav-btn:hover { background: rgba(255, 255, 255, 0.08); }
        .nav-btn:active { transform: scale(0.95); }

        .tb-right {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }
        .mode-group {
          display: inline-flex;
          background: rgba(2, 6, 23, 0.5);
          border: 1px solid rgba(148, 163, 184, 0.2);
          border-radius: 12px;
          padding: 3px;
          gap: 2px;
        }
        .mode-btn {
          border: none;
          background: transparent;
          color: #94a3b8;
          font-size: 12.5px;
          font-weight: 800;
          padding: 6px 12px;
          border-radius: 9px;
          cursor: pointer;
          transition: background 0.15s ease, color 0.15s ease;
        }
        .mode-btn.active {
          background: rgba(56, 189, 248, 0.24);
          color: #e0f2fe;
        }
        .primary-btn {
          border: 1px solid rgba(56, 189, 248, 0.55);
          background: linear-gradient(135deg, rgba(14, 165, 233, 0.35), rgba(56, 189, 248, 0.2));
          color: #f0f9ff;
          font-size: 12.5px;
          font-weight: 800;
          padding: 7px 13px;
          border-radius: 12px;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 5px;
        }
        .primary-btn:hover { background: rgba(14, 165, 233, 0.42); }
        .primary-btn:active { transform: scale(0.96); }
        .ghost-btn {
          border: 1px solid rgba(148, 163, 184, 0.22);
          background: rgba(255, 255, 255, 0.05);
          color: #cbd5e1;
          font-size: 12.5px;
          font-weight: 700;
          padding: 7px 11px;
          border-radius: 11px;
          cursor: pointer;
        }
        .ghost-btn:active { transform: scale(0.95); }

        /* Filters + Search Row */
        .tb-subrow {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          flex-wrap: wrap;
        }
        .cal-pills {
          display: flex;
          align-items: center;
          gap: 6px;
          overflow-x: auto;
          scrollbar-width: none;
          max-width: 100%;
          padding-bottom: 1px;
        }
        .cal-pills::-webkit-scrollbar { display: none; }
        .cal-pill {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          border: 1px solid rgba(148, 163, 184, 0.22);
          background: rgba(255, 255, 255, 0.05);
          color: #e2e8f0;
          font-size: 11.5px;
          font-weight: 700;
          padding: 5px 10px;
          border-radius: 999px;
          cursor: pointer;
          white-space: nowrap;
          flex-shrink: 0;
          transition: opacity 0.15s ease, background 0.15s ease, border-color 0.15s ease;
        }
        .cal-pill.off {
          opacity: 0.42;
          background: rgba(255, 255, 255, 0.02);
        }
        .cal-pill-dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          flex-shrink: 0;
        }
        .search-wrap {
          position: relative;
          min-width: 190px;
          flex: 0 1 240px;
        }
        .search-input {
          width: 100%;
          background: rgba(2, 6, 23, 0.48);
          border: 1px solid rgba(148, 163, 184, 0.22);
          border-radius: 11px;
          color: #f8fafc;
          font-size: 12.5px;
          padding: 7px 28px 7px 11px;
          outline: none;
        }
        .search-input:focus { border-color: rgba(56, 189, 248, 0.55); }
        .search-clear {
          position: absolute;
          right: 7px;
          top: 50%;
          transform: translateY(-50%);
          border: none;
          background: transparent;
          color: #94a3b8;
          cursor: pointer;
          font-size: 13px;
          padding: 2px 4px;
        }

        /* Month Layout: Split Grid + Day Inspector */
        .month-layout {
          display: grid;
          grid-template-columns: minmax(0, 1fr) 330px;
          gap: 12px;
          align-items: start;
        }
        .glass-card {
          background: linear-gradient(155deg, rgba(15, 23, 42, 0.84), rgba(15, 23, 42, 0.68));
          border: 1px solid rgba(148, 163, 184, 0.19);
          border-radius: 22px;
          padding: 14px;
          backdrop-filter: blur(12px);
          box-shadow: 0 10px 30px rgba(2, 6, 23, 0.34);
        }
        .dow-row {
          display: grid;
          grid-template-columns: repeat(7, 1fr);
          gap: 6px;
          margin-bottom: 8px;
        }
        .dow-lbl {
          text-align: center;
          font-size: 11px;
          font-weight: 800;
          letter-spacing: 0.06em;
          text-transform: uppercase;
          color: #94a3b8;
          padding: 4px 0;
        }
        .month-grid {
          display: grid;
          grid-template-columns: repeat(7, minmax(0, 1fr));
          gap: 6px;
        }
        .day-cell {
          min-height: 102px;
          border-radius: 14px;
          border: 1px solid rgba(148, 163, 184, 0.13);
          background: rgba(255, 255, 255, 0.03);
          padding: 7px 6px 6px;
          display: flex;
          flex-direction: column;
          gap: 4px;
          cursor: pointer;
          transition: background 0.14s ease, border-color 0.14s ease;
          min-width: 0;
          overflow: hidden;
        }
        .day-cell:hover {
          background: rgba(255, 255, 255, 0.065);
          border-color: rgba(148, 163, 184, 0.26);
        }
        .day-cell.other-month { opacity: 0.42; }
        .day-cell.is-today {
          border-color: rgba(56, 189, 248, 0.55);
          background: rgba(56, 189, 248, 0.09);
        }
        .day-cell.is-selected {
          border-color: #38bdf8;
          box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.5), inset 0 0 16px rgba(56, 189, 248, 0.12);
        }
        .day-num-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 4px;
        }
        .day-num {
          font-size: 12.5px;
          font-weight: 800;
          color: #e2e8f0;
          width: 24px;
          height: 24px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          border-radius: 50%;
        }
        .day-cell.is-today .day-num {
          background: #0ea5e9;
          color: #fff;
        }
        .day-ev-pills {
          display: flex;
          flex-direction: column;
          gap: 3px;
          min-width: 0;
        }
        .day-ev-pill {
          font-size: 10.5px;
          font-weight: 700;
          padding: 2px 5px;
          border-radius: 6px;
          color: #f8fafc;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          border-left: 3px solid transparent;
          line-height: 1.3;
        }
        .day-ev-more {
          font-size: 10px;
          font-weight: 800;
          color: #94a3b8;
          padding-left: 3px;
        }
        .day-dots {
          display: none;
          flex-wrap: wrap;
          gap: 3px;
          justify-content: center;
          margin-top: auto;
        }
        .day-dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
        }

        /* Selected Day Inspector Panel */
        .day-panel {
          display: flex;
          flex-direction: column;
          gap: 12px;
          position: sticky;
          top: 12px;
        }
        .day-panel-head {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: 8px;
          border-bottom: 1px solid rgba(148, 163, 184, 0.16);
          padding-bottom: 10px;
        }
        .day-panel-title {
          font-size: 16px;
          font-weight: 900;
          color: #f8fafc;
          line-height: 1.2;
        }
        .day-panel-sub {
          font-size: 12px;
          color: #94a3b8;
          margin-top: 2px;
        }
        .ev-stack {
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .ev-card {
          display: flex;
          align-items: stretch;
          gap: 10px;
          padding: 10px 12px;
          border-radius: 14px;
          background: rgba(255, 255, 255, 0.045);
          border: 1px solid rgba(148, 163, 184, 0.16);
          cursor: pointer;
          text-align: left;
          color: inherit;
          width: 100%;
          transition: background 0.14s ease, border-color 0.14s ease;
        }
        .ev-card:hover {
          background: rgba(255, 255, 255, 0.08);
          border-color: rgba(148, 163, 184, 0.3);
        }
        .ev-bar {
          width: 4px;
          border-radius: 99px;
          flex-shrink: 0;
        }
        .ev-info {
          display: flex;
          flex-direction: column;
          gap: 3px;
          min-width: 0;
          flex: 1;
        }
        .ev-meta-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
        }
        .ev-time {
          font-size: 11.5px;
          font-weight: 700;
          color: #94a3b8;
        }
        .ev-badge {
          font-size: 10px;
          font-weight: 800;
          padding: 2px 7px;
          border-radius: 999px;
          white-space: nowrap;
        }
        .ev-title {
          font-size: 14px;
          font-weight: 800;
          color: #f8fafc;
          line-height: 1.25;
        }
        .ev-loc {
          font-size: 11.5px;
          color: #94a3b8;
        }
        .empty-note {
          font-size: 13px;
          color: #94a3b8;
          text-align: center;
          padding: 22px 10px;
        }

        /* Week View */
        .week-grid {
          display: grid;
          grid-template-columns: repeat(7, minmax(0, 1fr));
          gap: 8px;
        }
        .week-col {
          background: rgba(255, 255, 255, 0.035);
          border: 1px solid rgba(148, 163, 184, 0.15);
          border-radius: 16px;
          padding: 10px 8px;
          display: flex;
          flex-direction: column;
          gap: 8px;
          min-height: 260px;
          min-width: 0;
        }
        .week-col.is-today {
          border-color: rgba(56, 189, 248, 0.55);
          background: rgba(56, 189, 248, 0.08);
        }
        .week-col-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding-bottom: 6px;
          border-bottom: 1px solid rgba(148, 163, 184, 0.14);
        }
        .week-dow {
          font-size: 11px;
          font-weight: 800;
          text-transform: uppercase;
          color: #94a3b8;
        }
        .week-daynum {
          font-size: 15px;
          font-weight: 900;
          color: #f8fafc;
        }
        .week-col.is-today .week-daynum { color: #38bdf8; }
        .week-ev {
          border: none;
          width: 100%;
          text-align: left;
          color: #f8fafc;
          padding: 6px 7px;
          border-radius: 10px;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .week-ev-time { font-size: 10px; font-weight: 800; opacity: 0.85; }
        .week-ev-name { font-size: 12px; font-weight: 800; line-height: 1.25; }

        /* Agenda View */
        .agenda-list {
          display: flex;
          flex-direction: column;
          gap: 14px;
        }
        .agenda-group {
          display: grid;
          grid-template-columns: 150px minmax(0, 1fr);
          gap: 12px;
          align-items: start;
          padding-bottom: 12px;
          border-bottom: 1px solid rgba(148, 163, 184, 0.13);
        }
        .agenda-group:last-child { border-bottom: none; padding-bottom: 0; }
        .agenda-day-hdr {
          display: flex;
          flex-direction: column;
          gap: 2px;
          padding-top: 4px;
        }
        .agenda-day-main {
          font-size: 14px;
          font-weight: 900;
          color: #f8fafc;
        }
        .agenda-day-main.today { color: #38bdf8; }
        .agenda-day-sub {
          font-size: 11.5px;
          color: #94a3b8;
        }

        /* Responsive Mobile & Tablet */
        @media (max-width: 960px) {
          .month-layout { grid-template-columns: 1fr; }
          .day-panel { position: static; }
          .week-grid { grid-template-columns: 1fr; }
          .week-col { min-height: auto; }
        }
        @media (max-width: 640px) {
          .cal-shell { padding: 10px 10px calc(24px + env(safe-area-inset-bottom, 0px)); gap: 10px; }
          .cal-toolbar { padding: 12px; border-radius: 18px; }
          .tb-heading { font-size: 18px; min-width: 0; }
          .glass-card { padding: 11px; border-radius: 18px; }
          .month-grid { gap: 4px; }
          .day-cell { min-height: 58px; padding: 5px 3px; align-items: center; }
          .day-ev-pills { display: none; }
          .day-dots { display: flex; }
          .agenda-group { grid-template-columns: 1fr; gap: 6px; }
          .search-wrap { flex: 1 1 100%; }
        }
      </style>

      <div class="cal-shell">
        <div class="cal-toolbar" id="calToolbar"></div>
        <div id="calMain"></div>
      </div>
    `;
  }

  _getModalCss() {
    return `
      .ev-badge {
        font-size: 12px;
        font-weight: 800;
        padding: 3px 10px;
        border-radius: 999px;
        white-space: nowrap;
      }
      .detail-meta {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        align-items: center;
        font-size: 13px;
        color: #cbd5e1;
      }
      .detail-desc {
        background: rgba(2, 6, 23, 0.45);
        border: 1px solid rgba(148, 163, 184, 0.16);
        border-radius: 12px;
        padding: 10px 12px;
        font-size: 13px;
        line-height: 1.45;
        color: #cbd5e1;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .cal-create-form {
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .form-field {
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      .form-field label {
        font-size: 11.5px;
        font-weight: 800;
        color: #94a3b8;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
      .form-input, .form-select, .form-textarea {
        width: 100%;
        background: rgba(2, 6, 23, 0.55);
        border: 1px solid rgba(148, 163, 184, 0.24);
        border-radius: 11px;
        color: #f8fafc;
        font-size: 13.5px;
        padding: 9px 11px;
        outline: none;
        font-family: inherit;
      }
      .form-input:focus, .form-select:focus, .form-textarea:focus {
        border-color: #38bdf8;
      }
      .form-grid-2 {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
      }
      .form-check {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 13px;
        font-weight: 700;
        color: #e2e8f0;
        cursor: pointer;
      }
      .form-err {
        font-size: 12.5px;
        color: #fca5a5;
        min-height: 16px;
      }
      .form-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        padding-top: 4px;
      }
      .primary-btn {
        border: 1px solid rgba(56, 189, 248, 0.55);
        background: linear-gradient(135deg, rgba(14, 165, 233, 0.35), rgba(56, 189, 248, 0.2));
        color: #f0f9ff;
        font-size: 12.5px;
        font-weight: 800;
        padding: 7px 13px;
        border-radius: 12px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 5px;
      }
      .primary-btn:hover { background: rgba(14, 165, 233, 0.42); }
      .primary-btn:active { transform: scale(0.96); }
      .ghost-btn {
        border: 1px solid rgba(148, 163, 184, 0.22);
        background: rgba(255, 255, 255, 0.05);
        color: #cbd5e1;
        font-size: 12.5px;
        font-weight: 700;
        padding: 7px 11px;
        border-radius: 11px;
        cursor: pointer;
      }
      .ghost-btn:active { transform: scale(0.95); }
      @media (max-width: 640px) {
        .form-grid-2 { grid-template-columns: 1fr; }
      }
    `;
  }

  // === Toolbar & View Renderers (Month, Week, Agenda) ===

  _renderAll() {
    if (!this._initialized) return;
    this._renderToolbar();
    this._renderMain();
    this._renderDetailModal();
  }

  _headingTitle() {
    if (this._viewMode === 'month') {
      return this._cursorDate.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    }
    if (this._viewMode === 'week') {
      const ws = new Date(this._cursorDate.getFullYear(), this._cursorDate.getMonth(), this._cursorDate.getDate() - this._cursorDate.getDay());
      const we = new Date(ws.getTime() + 6 * 86400000);
      const a = ws.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      const b = we.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
      return `${a} – ${b}`;
    }
    const end = new Date(this._cursorDate.getTime() + 45 * 86400000);
    return `${this._cursorDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} – ${end.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
  }

  // Render navigation, view toggles, calendar filter pills, and search input
  // while preserving active search focus, caret position, and pill scroll offset.
  _renderToolbar() {
    const tb = this.shadowRoot && this.shadowRoot.getElementById('calToolbar');
    if (!tb) return;
    const calIds = this._getCalendarEntities();
    const activeFocused = this.shadowRoot.activeElement && this.shadowRoot.activeElement.id === 'calSearchInput';
    const selStart = activeFocused ? this.shadowRoot.activeElement.selectionStart : null;

    const allOn = this._hiddenCals.size === 0;
    const pillsHtml = [
      `<button class="cal-pill ${allOn ? '' : 'off'}" data-cal-toggle="__all__">All</button>`,
      ...calIds.map((cid) => {
        const meta = this._getCalendarMeta(cid);
        const isOff = this._hiddenCals.has(cid);
        const cnt = this._rawEvents.filter((e) => e.entityId === cid).length;
        return `
          <button class="cal-pill ${isOff ? 'off' : ''}" data-cal-toggle="${this._escHtml(cid)}" style="${!isOff ? `border-color:${meta.color}66;` : ''}">
            <span class="cal-pill-dot" style="background:${meta.color};"></span>
            <span>${this._escHtml(meta.label)}</span>
            ${cnt > 0 ? `<span style="opacity:.7;">(${cnt})</span>` : ''}
          </button>
        `;
      }),
    ].join('');

    const prevPillsLeft = tb.querySelector('.cal-pills')?.scrollLeft || 0;
    tb.innerHTML = `
      <div class="tb-row">
        <div class="tb-left">
          <div class="tb-heading">${this._escHtml(this._headingTitle())}</div>
          <div class="nav-group">
            <button class="nav-btn" id="prevBtn" title="Previous">◀</button>
            <button class="nav-btn" id="todayBtn">Today</button>
            <button class="nav-btn" id="nextBtn" title="Next">▶</button>
          </div>
        </div>
        <div class="tb-right">
          <div class="mode-group">
            <button class="mode-btn ${this._viewMode === 'month' ? 'active' : ''}" data-mode="month">Month</button>
            <button class="mode-btn ${this._viewMode === 'week' ? 'active' : ''}" data-mode="week">Week</button>
            <button class="mode-btn ${this._viewMode === 'agenda' ? 'active' : ''}" data-mode="agenda">Agenda</button>
          </div>
          <button class="ghost-btn" id="refreshBtn" title="Refresh events">${this._loading ? 'Syncing…' : '↻'}</button>
          <button class="primary-btn" id="newEventBtn">+ New Event</button>
        </div>
      </div>
      <div class="tb-subrow">
        <div class="cal-pills">${pillsHtml}</div>
        <div class="search-wrap">
          <input class="search-input" id="calSearchInput" type="text" placeholder="Search events…" value="${this._escHtml(this._searchQuery)}" />
          ${this._searchQuery ? `<button class="search-clear" id="searchClearBtn">✕</button>` : ''}
        </div>
      </div>
    `;
    const nextPills = tb.querySelector('.cal-pills');
    if (nextPills && prevPillsLeft) nextPills.scrollLeft = prevPillsLeft;

    tb.querySelector('#prevBtn').addEventListener('click', () => this._stepRange(-1));
    tb.querySelector('#todayBtn').addEventListener('click', () => this._jumpToday());
    tb.querySelector('#nextBtn').addEventListener('click', () => this._stepRange(1));
    tb.querySelector('#refreshBtn').addEventListener('click', () => this._syncGoogleCalendarsAndFetch());
    tb.querySelector('#newEventBtn').addEventListener('click', () => this._openCreateModal());
    tb.querySelectorAll('.mode-btn').forEach((b) => {
      b.addEventListener('click', () => this._setViewMode(b.getAttribute('data-mode')));
    });
    tb.querySelectorAll('.cal-pill').forEach((b) => {
      b.addEventListener('click', () => this._toggleCalendarFilter(b.getAttribute('data-cal-toggle')));
    });
    const searchEl = tb.querySelector('#calSearchInput');
    if (searchEl) {
      searchEl.addEventListener('input', (e) => {
        this._searchQuery = e.target.value;
        this._renderMain();
        const clr = tb.querySelector('#searchClearBtn');
        if (this._searchQuery && !clr) {
          this._renderToolbar();
        } else if (!this._searchQuery && clr) {
          this._renderToolbar();
        }
      });
      if (activeFocused) {
        searchEl.focus();
        if (typeof selStart === 'number') searchEl.setSelectionRange(selStart, selStart);
      }
    }
    const clrBtn = tb.querySelector('#searchClearBtn');
    if (clrBtn) {
      clrBtn.addEventListener('click', () => {
        this._searchQuery = '';
        this._renderAll();
      });
    }
  }

  _renderMain() {
    const main = this.shadowRoot && this.shadowRoot.getElementById('calMain');
    if (!main) return;
    const events = this._getFilteredEvents();
    if (this._viewMode === 'month') {
      this._renderMonthView(main, events);
    } else if (this._viewMode === 'week') {
      this._renderWeekView(main, events);
    } else {
      this._renderAgendaView(main, events);
    }
  }

  // Render a 6-week (42-day) grid paired with a selected-day inspector panel.
  _renderMonthView(container, events) {
    const y = this._cursorDate.getFullYear();
    const m = this._cursorDate.getMonth();
    const firstOfMonth = new Date(y, m, 1, 0, 0, 0, 0);
    const gridStart = new Date(firstOfMonth.getTime() - firstOfMonth.getDay() * 86400000);
    const todayKey = this._dateKey(this._today);
    const selKey = this._dateKey(this._selectedDate);

    const dows = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const cells = [];
    const cellDates = [];

    for (let i = 0; i < 42; i++) {
      const dt = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i, 0, 0, 0, 0);
      cellDates.push(dt);
      const dk = this._dateKey(dt);
      const dayEvs = this._eventsForDay(dt, events);
      const otherMonth = dt.getMonth() !== m;
      const isToday = dk === todayKey;
      const isSelected = dk === selKey;

      const pillsHtml = dayEvs.slice(0, 3).map((ev) => {
        const st = this._fmtShortTime(ev);
        const bg = `${ev.calColor}29`;
        return `<div class="day-ev-pill" style="background:${bg};border-left-color:${ev.calColor};" title="${this._escHtml(ev.summary)}">${st ? `<span style="opacity:.78;">${this._escHtml(st)}</span> ` : ''}${this._escHtml(ev.summary)}</div>`;
      }).join('');
      const moreHtml = dayEvs.length > 3 ? `<div class="day-ev-more">+${dayEvs.length - 3} more</div>` : '';
      const dotsHtml = dayEvs.slice(0, 5).map((ev) => `<span class="day-dot" style="background:${ev.calColor};"></span>`).join('');

      cells.push(`
        <div class="day-cell ${otherMonth ? 'other-month' : ''} ${isToday ? 'is-today' : ''} ${isSelected ? 'is-selected' : ''}" data-day-idx="${i}">
          <div class="day-num-row">
            <span class="day-num">${dt.getDate()}</span>
          </div>
          <div class="day-ev-pills">${pillsHtml}${moreHtml}</div>
          <div class="day-dots">${dotsHtml}</div>
        </div>
      `);
    }

    const selEvents = this._eventsForDay(this._selectedDate, events);
    const selHeading = this._selectedDate.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
    const selSub = selKey === todayKey
      ? 'Today'
      : `${selEvents.length} ${selEvents.length === 1 ? 'event' : 'events'}`;

    const dayListHtml = selEvents.length
      ? selEvents.map((ev, idx) => `
          <button class="ev-card" data-sel-ev="${idx}">
            <span class="ev-bar" style="background:${ev.calColor};"></span>
            <span class="ev-info">
              <span class="ev-meta-row">
                <span class="ev-time">${this._escHtml(this._fmtTimeRange(ev))}</span>
                <span class="ev-badge" style="background:${ev.calColor}22;border:1px solid ${ev.calColor}55;color:${ev.calColor};">${this._escHtml(ev.calShort)}</span>
              </span>
              <span class="ev-title">${this._escHtml(ev.summary)}</span>
              ${ev.location ? `<span class="ev-loc">📍 ${this._escHtml(ev.location)}</span>` : ''}
            </span>
          </button>
        `).join('')
      : `<div class="empty-note">No events on this day.</div>`;

    container.innerHTML = `
      <div class="month-layout">
        <div class="glass-card">
          <div class="dow-row">${dows.map((d) => `<div class="dow-lbl">${d}</div>`).join('')}</div>
          <div class="month-grid">${cells.join('')}</div>
        </div>
        <div class="glass-card day-panel">
          <div class="day-panel-head">
            <div>
              <div class="day-panel-title">${this._escHtml(selHeading)}</div>
              <div class="day-panel-sub">${this._escHtml(selSub)}</div>
            </div>
            <button class="ghost-btn" id="addOnDayBtn">+ Add</button>
          </div>
          <div class="ev-stack">${dayListHtml}</div>
        </div>
      </div>
    `;

    container.querySelectorAll('.day-cell').forEach((cell) => {
      cell.addEventListener('click', () => {
        const idx = Number(cell.getAttribute('data-day-idx'));
        if (cellDates[idx]) {
          this._selectedDate = new Date(cellDates[idx]);
          this._renderMain();
        }
      });
    });
    container.querySelectorAll('[data-sel-ev]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-sel-ev'));
        if (selEvents[idx]) this._openDetailModal(selEvents[idx]);
      });
    });
    const addBtn = container.querySelector('#addOnDayBtn');
    if (addBtn) addBtn.addEventListener('click', () => this._openCreateModal(this._selectedDate));
  }

  _renderWeekView(container, events) {
    const ws = new Date(this._cursorDate.getFullYear(), this._cursorDate.getMonth(), this._cursorDate.getDate() - this._cursorDate.getDay(), 0, 0, 0, 0);
    const todayKey = this._dateKey(this._today);
    const allWeekEvRefs = [];

    const cols = [];
    for (let i = 0; i < 7; i++) {
      const dt = new Date(ws.getFullYear(), ws.getMonth(), ws.getDate() + i, 0, 0, 0, 0);
      const dk = this._dateKey(dt);
      const isToday = dk === todayKey;
      const dayEvs = this._eventsForDay(dt, events);
      const dow = dt.toLocaleDateString(undefined, { weekday: 'short' });

      const evHtml = dayEvs.length
        ? dayEvs.map((ev) => {
            const refIdx = allWeekEvRefs.length;
            allWeekEvRefs.push(ev);
            return `
              <button class="week-ev" data-week-ev="${refIdx}" style="background:${ev.calColor}26;border-left:3px solid ${ev.calColor};">
                <span class="week-ev-time">${this._escHtml(ev.isAllDay ? 'All Day' : this._fmtShortTime(ev))} · ${this._escHtml(ev.calShort)}</span>
                <span class="week-ev-name">${this._escHtml(ev.summary)}</span>
              </button>
            `;
          }).join('')
        : `<div class="empty-note" style="padding:14px 4px;font-size:11.5px;">Clear</div>`;

      cols.push(`
        <div class="week-col ${isToday ? 'is-today' : ''}">
          <div class="week-col-head">
            <span class="week-dow">${dow}</span>
            <span class="week-daynum">${dt.getDate()}</span>
          </div>
          ${evHtml}
        </div>
      `);
    }

    container.innerHTML = `<div class="glass-card"><div class="week-grid">${cols.join('')}</div></div>`;
    container.querySelectorAll('[data-week-ev]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-week-ev'));
        if (allWeekEvRefs[idx]) this._openDetailModal(allWeekEvRefs[idx]);
      });
    });
  }

  // Group upcoming events by day, clamping ongoing multi-day events to the
  // window start so active events still appear at the top of the feed.
  _renderAgendaView(container, events) {
    const start = new Date(this._cursorDate.getFullYear(), this._cursorDate.getMonth(), this._cursorDate.getDate(), 0, 0, 0, 0);
    const todayKey = this._dateKey(this._today);
    const tomorrowKey = this._dateKey(new Date(this._today.getTime() + 86400000));

    const upcoming = events.filter((ev) => ev.endDate > start);
    if (!upcoming.length) {
      container.innerHTML = `<div class="glass-card"><div class="empty-note">No upcoming events in this range.</div></div>`;
      return;
    }

    const groups = new Map();
    for (const ev of upcoming) {
      const anchor = ev.startDate < start ? start : ev.startDate;
      const dk = this._dateKey(anchor);
      if (!groups.has(dk)) groups.set(dk, { date: new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate()), items: [] });
      groups.get(dk).items.push(ev);
    }

    const evRefs = [];
    const groupsHtml = Array.from(groups.entries()).map(([dk, g]) => {
      const isToday = dk === todayKey;
      const mainLbl = isToday
        ? 'Today'
        : (dk === tomorrowKey ? 'Tomorrow' : g.date.toLocaleDateString(undefined, { weekday: 'long' }));
      const subLbl = g.date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
      const cards = g.items.map((ev) => {
        const idx = evRefs.length;
        evRefs.push(ev);
        return `
          <button class="ev-card" data-ag-ev="${idx}">
            <span class="ev-bar" style="background:${ev.calColor};"></span>
            <span class="ev-info">
              <span class="ev-meta-row">
                <span class="ev-time">${this._escHtml(this._fmtTimeRange(ev))}</span>
                <span class="ev-badge" style="background:${ev.calColor}22;border:1px solid ${ev.calColor}55;color:${ev.calColor};">${this._escHtml(ev.calLabel)}</span>
              </span>
              <span class="ev-title">${this._escHtml(ev.summary)}</span>
              ${ev.location ? `<span class="ev-loc">📍 ${this._escHtml(ev.location)}</span>` : ''}
            </span>
          </button>
        `;
      }).join('');
      return `
        <div class="agenda-group">
          <div class="agenda-day-hdr">
            <span class="agenda-day-main ${isToday ? 'today' : ''}">${this._escHtml(mainLbl)}</span>
            <span class="agenda-day-sub">${this._escHtml(subLbl)}</span>
          </div>
          <div class="ev-stack">${cards}</div>
        </div>
      `;
    }).join('');

    container.innerHTML = `<div class="glass-card"><div class="agenda-list">${groupsHtml}</div></div>`;
    container.querySelectorAll('[data-ag-ev]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-ag-ev'));
        if (evRefs[idx]) this._openDetailModal(evRefs[idx]);
      });
    });
  }

  // === Modal Portals (Event Detail & Create Form) ===

  _renderDetailModal() {
    if (!this._detailEvent) {
      if (window.HubModal) window.HubModal.closePortal('cal-detail', true);
      return;
    }
    if (window.HubCalendar && typeof window.HubCalendar.openEventModal === 'function') {
      window.HubCalendar.openEventModal(this._detailEvent, {
        portalId: 'cal-detail',
        onClose: () => { this._detailEvent = null; },
      });
    }
  }

  // Mount or reuse the `cal-create` modal portal (tracking the active card
  // instance on `body.__calHubOwner` so listeners are only bound once).
  _renderCreateModal(prefillDate) {
    if (!window.HubModal) return;
    const portal = window.HubModal.getPortal('cal-create', {
      title: 'New Calendar Event',
      maxWidth: '520px',
      flush: false,
      extraCss: this._getModalCss(),
      onClose: () => {
        this._createOpen = false;
        this._createError = '';
      },
    });
    const body = portal.bodyEl;
    body.__calHubOwner = this;

    if (!body.querySelector('#createForm')) {
      body.innerHTML = `
        <form class="cal-create-form" id="createForm">
          <div class="form-field">
            <label for="evCalSelect">Calendar</label>
            <select class="form-select" id="evCalSelect"></select>
          </div>
          <div class="form-field">
            <label for="evSummary">Title</label>
            <input class="form-input" id="evSummary" type="text" placeholder="Event title" required />
          </div>
          <label class="form-check">
            <input type="checkbox" id="evAllDay" />
            <span>All-day event</span>
          </label>
          <div class="form-grid-2">
            <div class="form-field">
              <label for="evStartDate">Start Date</label>
              <input class="form-input" id="evStartDate" type="date" required />
            </div>
            <div class="form-field">
              <label for="evEndDate">End Date</label>
              <input class="form-input" id="evEndDate" type="date" required />
            </div>
          </div>
          <div class="form-grid-2" id="evTimeRow">
            <div class="form-field">
              <label for="evStartTime">Start Time</label>
              <input class="form-input" id="evStartTime" type="time" value="09:00" />
            </div>
            <div class="form-field">
              <label for="evEndTime">End Time</label>
              <input class="form-input" id="evEndTime" type="time" value="10:00" />
            </div>
          </div>
          <div class="form-field">
            <label for="evLocation">Location (optional)</label>
            <input class="form-input" id="evLocation" type="text" placeholder="Address or place" />
          </div>
          <div class="form-field">
            <label for="evDescription">Notes (optional)</label>
            <textarea class="form-textarea" id="evDescription" rows="3" placeholder="Details"></textarea>
          </div>
          <div class="form-err" id="createErr"></div>
          <div class="form-actions">
            <button type="button" class="ghost-btn" id="createCancelBtn">Cancel</button>
            <button type="submit" class="primary-btn" id="createSubmitBtn">Save Event</button>
          </div>
        </form>
      `;
      body.querySelector('#createCancelBtn').addEventListener('click', () => {
        if (body.__calHubOwner) body.__calHubOwner._closeCreateModal();
      });
      body.querySelector('#evAllDay').addEventListener('change', (e) => {
        body.querySelector('#evTimeRow').style.display = e.target.checked ? 'none' : 'grid';
      });
      body.querySelector('#evStartDate').addEventListener('change', (e) => {
        const endEl = body.querySelector('#evEndDate');
        if (!endEl.value || endEl.value < e.target.value) endEl.value = e.target.value;
      });
      body.querySelector('#createForm').addEventListener('submit', (e) => {
        if (body.__calHubOwner) body.__calHubOwner._submitCreateEvent(e, body);
      });
    }

    const q = (id) => body.querySelector(`#${id}`);
    const writableCals = this._getCalendarEntities().filter((cid) => this._getCalendarMeta(cid).writable);
    q('evCalSelect').innerHTML = writableCals.map((cid) => {
      const m = this._getCalendarMeta(cid);
      return `<option value="${this._escHtml(cid)}">${this._escHtml(m.label)}</option>`;
    }).join('');

    const dk = this._dateKey(prefillDate);
    q('evSummary').value = '';
    q('evAllDay').checked = false;
    q('evTimeRow').style.display = 'grid';
    q('evStartDate').value = dk;
    q('evEndDate').value = dk;
    q('evStartTime').value = '09:00';
    q('evEndTime').value = '10:00';
    q('evLocation').value = '';
    q('evDescription').value = '';
    q('createErr').textContent = '';

    portal.open();
    setTimeout(() => {
      const inp = q('evSummary');
      if (inp) inp.focus();
    }, 60);
  }
}

// === Custom Element Registration ===

const CAL_HUB_VER = 11;
window.HubCore.registerCard(
  'unified-calendar-hub',
  UnifiedCalendarHub,
  CAL_HUB_VER,
  {
    name: 'Unified Calendar Hub',
    description: 'Modern multi-calendar Month, Week, and Agenda dashboard for Home Assistant.',
  },
  (el) => {
    if ((el._calendarHubVersion || 0) < CAL_HUB_VER) {
      el._calendarHubVersion = CAL_HUB_VER;
      el._renderSkeleton();
      el._renderAll();
      if (el._hass) el._fetchEvents(true);
    }
  }
);
