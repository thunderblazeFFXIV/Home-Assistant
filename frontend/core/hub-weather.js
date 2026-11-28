/**
 * Home Hub — Universal Weather Web Component & Cache Service (hub-weather.js) v6
 *
 * Load-order role: Loaded in `extra_modules` after `hub-core.js` and `hub-api.js`
 * so Overview (modal mode) and School Hub (panel mode) share a single normalized
 * weather payload, 60s request cache, and `<hub-weather>` Shadow DOM component.
 *
 * Provides:
 *   1. `window.HubWeather`:
 *      - `fetch(hass, { force })`: 60s in-memory cached unified weather fetcher calling
 *        `HubApi.get('weather_hub', { cmd: 'status' })`, falling back automatically
 *        to `school_hub` and `hass.states['weather.forecast_home']`.
 *      - `formatCondition(raw)` & `iconForCondition(cond, isDay)`.
 *   2. `<hub-weather>` Web Component (Shadow DOM, `--ht-*` theme aware):
 *      - `mode="modal"` (area/station badge + compact hero + hourly strip + 7-day forecast for Overview modal)
 *      - `mode="panel"` (full panel card with header badge, hero, school windows, outfit
 *        advisor, hourly timeline, and 7-day outlook for School Hub)
 */

(() => {
  const HUB_WEATHER_VER = 6;
  if ((window.__hubWeatherVer || 0) >= HUB_WEATHER_VER && customElements.get('hub-weather') && window.HubWeather) {
    return;
  }
  window.__hubWeatherVer = HUB_WEATHER_VER;

  // ===========================================================================
  // 1. Cache & Weather Condition Formatting Helpers
  // ===========================================================================
  const CACHE_TTL_MS = 60000;
  // Shared cache with in-flight `pending` promise so concurrent mounts coalesce into one fetch.
  const _cache = { data: null, ts: 0, pending: null };

  function esc(str) {
    if (window.HubCore && typeof window.HubCore.esc === 'function') {
      return window.HubCore.esc(str);
    }
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const COND_MAP = {
    sunny: 'Sunny',
    clear: 'Clear',
    'clear-night': 'Clear Night',
    clearnight: 'Clear Night',
    partlycloudy: 'Partly Cloudy',
    'partly-cloudy': 'Partly Cloudy',
    partly_cloudy: 'Partly Cloudy',
    mostlycloudy: 'Mostly Cloudy',
    'mostly-cloudy': 'Mostly Cloudy',
    mostly_cloudy: 'Mostly Cloudy',
    mostlysunny: 'Mostly Sunny',
    'mostly-sunny': 'Mostly Sunny',
    mostly_sunny: 'Mostly Sunny',
    cloudy: 'Cloudy',
    overcast: 'Overcast',
    rainy: 'Rainy',
    rain: 'Rain',
    pouring: 'Heavy Rain',
    lightning: 'Lightning',
    'lightning-rainy': 'Thunderstorm',
    thunderstorm: 'Thunderstorm',
    snowy: 'Snowy',
    snow: 'Snow',
    'snowy-rainy': 'Rain & Snow',
    sleet: 'Sleet',
    hail: 'Hail',
    fog: 'Foggy',
    foggy: 'Foggy',
    mist: 'Misty',
    windy: 'Windy',
    'windy-variant': 'Windy & Cloudy',
    exceptional: 'Severe Weather',
  };

  /** Maps HA weather slugs or raw condition strings into clean Title Case labels. */
  function formatCondition(raw) {
    const str = String(raw || '').trim();
    if (!str) return '';
    const key = str.toLowerCase();
    if (COND_MAP[key]) return COND_MAP[key];
    return str.replace(/[-_]/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
  }

  /** Maps a condition slug or descriptive phrase to a weather emoji (passing existing emojis through). */
  function iconForCondition(cond, isDay = true) {
    const raw = String(cond || '').trim();
    if (!raw) return '🌤️';
    // Pass through if already an emoji/symbol
    if (/^[\u2600-\u27BF\uD83C-\uDBFF]/.test(raw)) return raw;
    const key = raw.toLowerCase();
    const map = {
      sunny: '☀️',
      clear: isDay ? '☀️' : '🌙',
      'clear-night': '🌙',
      clearnight: '🌙',
      partlycloudy: isDay ? '⛅' : '☁️',
      'partly-cloudy': isDay ? '⛅' : '☁️',
      'partly cloudy': isDay ? '⛅' : '☁️',
      'mostly sunny': '🌤️',
      mostlysunny: '🌤️',
      'mostly cloudy': '🌥️',
      mostlycloudy: '🌥️',
      cloudy: '☁️',
      overcast: '☁️',
      rainy: '🌧️',
      rain: '🌧️',
      showers: '🌦️',
      pouring: '⛈️',
      'heavy rain': '⛈️',
      lightning: '⚡',
      'lightning-rainy': '⛈️',
      thunderstorm: '⛈️',
      snowy: '❄️',
      snow: '❄️',
      'snowy-rainy': '🌨️',
      'rain & snow': '🌨️',
      sleet: '🌨️',
      hail: '🌨️',
      fog: '🌫️',
      foggy: '🌫️',
      mist: '🌫️',
      windy: '💨',
      'windy-variant': '💨',
      exceptional: '⚠️',
    };
    if (map[key]) return map[key];
    if (key.includes('thunder') || key.includes('lightning')) return '⛈️';
    if (key.includes('snow') || key.includes('flurr')) return '❄️';
    if (key.includes('sleet') || key.includes('freezing')) return '🌨️';
    if (key.includes('rain') || key.includes('shower') || key.includes('drizzle')) return '🌧️';
    if (key.includes('fog') || key.includes('mist') || key.includes('haze')) return '🌫️';
    if (key.includes('wind')) return '💨';
    if (key.includes('partly') || key.includes('mostly sunny')) return '🌤️';
    if (key.includes('cloud') || key.includes('overcast')) return '☁️';
    if (key.includes('sun') || key.includes('clear')) return isDay ? '☀️' : '🌙';
    return '🌤️';
  }

  // ===========================================================================
  // 2. Payload Normalization (Backend Weather Hub & HA Entity Schemas)
  // ===========================================================================
  /** Normalizes an hourly forecast entry across backend `weather_hub` and HA `weather.get_forecasts` formats. */
  function _normalizeHourEntry(h) {
    if (!h || typeof h !== 'object') return null;
    const rawCond = h.condition || '';
    const iso = h.iso || h.datetime || h.time || '';
    let label = h.label || '';
    if (!label && iso) {
      const dt = new Date(iso);
      if (!Number.isNaN(dt.getTime())) {
        label = dt.toLocaleTimeString([], { hour: 'numeric' });
      }
    }
    const tempVal = h.temp_f ?? h.temperature ?? h.temp;
    const popVal = h.precip_prob ?? h.precipitation_probability ?? h.precip_pct ?? h.pop ?? 0;
    return {
      iso,
      hour: h.hour != null ? Number(h.hour) : null,
      label: label || '--',
      temp_f: tempVal != null && !Number.isNaN(Number(tempVal)) ? Math.round(Number(tempVal)) : '--',
      precip_prob: popVal != null && !Number.isNaN(Number(popVal)) ? Math.round(Number(popVal)) : 0,
      condition: formatCondition(rawCond) || '--',
      icon: h.icon || iconForCondition(rawCond),
      is_bus_hour: Boolean(h.is_bus_hour),
    };
  }

  /** Normalizes a daily forecast entry into `{ date, day_name, high_f, low_f, precip_prob, condition, icon }`. */
  function _normalizeDailyEntry(d, idx) {
    if (!d || typeof d !== 'object') return null;
    const rawCond = d.condition || d.summary || '';
    const dtStr = d.date || d.datetime || '';
    let dayName = d.day_name || d.day || d.label || '';
    if (!dayName && dtStr) {
      if (idx === 0) dayName = 'Today';
      else if (idx === 1) dayName = 'Tomorrow';
      else {
        // Anchor bare YYYY-MM-DD dates at local noon so negative UTC offsets never shift the weekday backward.
        const dt = new Date(dtStr.includes('T') ? dtStr : `${dtStr}T12:00:00`);
        if (!Number.isNaN(dt.getTime())) {
          dayName = dt.toLocaleDateString([], { weekday: 'short', month: 'numeric', day: 'numeric' });
        }
      }
    }
    const hiVal = d.high_f ?? d.temperature ?? d.high;
    const loVal = d.low_f ?? d.templow ?? d.low;
    const popVal = d.precip_prob ?? d.precipitation_probability ?? d.precip_pct ?? d.pop ?? 0;
    return {
      date: dtStr,
      day_name: dayName || (idx === 0 ? 'Today' : `Day ${idx + 1}`),
      high_f: hiVal != null && !Number.isNaN(Number(hiVal)) ? Math.round(Number(hiVal)) : '--',
      low_f: loVal != null && !Number.isNaN(Number(loVal)) ? Math.round(Number(loVal)) : '--',
      precip_prob: popVal != null && !Number.isNaN(Number(popVal)) ? Math.round(Number(popVal)) : 0,
      condition: formatCondition(rawCond) || '--',
      icon: d.icon || iconForCondition(rawCond),
    };
  }

  /** Normalizes any raw weather object into the canonical schema consumed by `<hub-weather>`. */
  function _normalizeWeather(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const cur = raw.current || {};
    const today = raw.today || {};
    const sw = raw.school_windows || {};
    const normWin = (w, defLabel) => {
      const o = w || {};
      const cond = formatCondition(o.condition || '') || '--';
      return {
        label: o.label || defLabel,
        time: o.time || '',
        temp_f: o.temp_f != null ? o.temp_f : '--',
        feels_like_f: o.feels_like_f != null ? o.feels_like_f : (o.temp_f != null ? o.temp_f : '--'),
        precip_prob: o.precip_prob != null ? Number(o.precip_prob) : 0,
        wind_mph: o.wind_mph != null ? o.wind_mph : 0,
        condition: cond,
        icon: o.icon || iconForCondition(o.condition),
      };
    };

    const hourlySchool = Array.isArray(raw.hourly)
      ? raw.hourly.map(_normalizeHourEntry).filter(Boolean)
      : [];
    const hourly24Raw = Array.isArray(raw.hourly_24h) && raw.hourly_24h.length
      ? raw.hourly_24h
      : raw.hourly;
    const hourly24 = Array.isArray(hourly24Raw)
      ? hourly24Raw.map(_normalizeHourEntry).filter(Boolean)
      : [];
    const daily = Array.isArray(raw.daily)
      ? raw.daily.map((d, i) => _normalizeDailyEntry(d, i)).filter(Boolean)
      : [];

    const curCond = formatCondition(cur.condition || '');
    const todayCond = formatCondition(today.condition || '');

    return {
      location: raw.location || 'Local Area',
      station: raw.station || 'Local Forecast',
      current: {
        temp_f: cur.temp_f != null ? cur.temp_f : '--',
        feels_like_f: cur.feels_like_f != null ? cur.feels_like_f : (cur.temp_f != null ? cur.temp_f : '--'),
        humidity: cur.humidity != null ? cur.humidity : '--',
        wind_mph: cur.wind_mph != null ? cur.wind_mph : '--',
        wind_gust_mph: cur.wind_gust_mph != null ? cur.wind_gust_mph : null,
        condition: curCond || '--',
        icon: cur.icon || iconForCondition(cur.condition),
      },
      today: {
        high_f: today.high_f != null ? today.high_f : (daily[0] ? daily[0].high_f : '--'),
        low_f: today.low_f != null ? today.low_f : (daily[0] ? daily[0].low_f : '--'),
        precip_prob_max: today.precip_prob_max != null ? today.precip_prob_max : (daily[0] ? daily[0].precip_prob : 0),
        precip_in: today.precip_in != null ? today.precip_in : 0,
        wind_max_mph: today.wind_max_mph != null ? today.wind_max_mph : null,
        condition: todayCond || curCond || '--',
        icon: today.icon || iconForCondition(today.condition || cur.condition),
        sunrise: today.sunrise || '',
        sunset: today.sunset || '',
      },
      school_windows: {
        morning_bus: normWin(sw.morning_bus, 'Morning Bus Stop'),
        recess: normWin(sw.recess, 'Midday / Recess'),
        afternoon_bus: normWin(sw.afternoon_bus, 'Afternoon Drop-Off'),
      },
      outfit_advisor: Array.isArray(raw.outfit_advisor) ? raw.outfit_advisor : [],
      hourly: hourlySchool,
      hourly_24h: hourly24,
      daily,
    };
  }

  // ===========================================================================
  // 3. Home Assistant Entity Fallback & Unified Cached Fetcher
  // ===========================================================================
  /**
   * Builds a normalized forecast from HA's native `weather.forecast_home` entity
   * and `weather.get_forecasts` WS service when custom backend endpoints are unavailable.
   */
  async function _buildHaFallback(hass) {
    if (!hass || !hass.states) return null;
    const wx = hass.states['weather.forecast_home'];
    const a = (wx && wx.attributes) || {};
    let hourly = [];
    let daily = [];

    const fetchType = async (ftype) => {
      try {
        let resp;
        if (window.HubApi && typeof window.HubApi.service === 'function') {
          resp = await window.HubApi.service(
            hass,
            'get_forecasts',
            { entity_id: 'weather.forecast_home', type: ftype },
            { domain: 'weather' },
          );
        } else {
          const res = await hass.callWS({
            type: 'call_service',
            domain: 'weather',
            service: 'get_forecasts',
            service_data: { entity_id: 'weather.forecast_home', type: ftype },
            return_response: true,
          });
          resp = (res && res.response) ? res.response : res;
        }
        const entry = resp && resp['weather.forecast_home'];
        return (entry && Array.isArray(entry.forecast)) ? entry.forecast : [];
      } catch (_) {
        return [];
      }
    };

    try {
      const [hRes, dRes] = await Promise.all([fetchType('hourly'), fetchType('daily')]);
      hourly = hRes.slice(0, 24);
      daily = dRes.slice(0, 7);
    } catch (_) {}

    if (!wx && !hourly.length && !daily.length) return null;

    const curTemp = typeof a.temperature === 'number' ? Math.round(a.temperature * 10) / 10 : '--';
    const curCond = wx ? wx.state : '';
    const firstDaily = daily[0] || {};
    return _normalizeWeather({
      location: (a.friendly_name && a.friendly_name !== 'Forecast Home') ? a.friendly_name : 'Home Forecast',
      station: 'Home Assistant Forecast',
      current: {
        temp_f: curTemp,
        feels_like_f: typeof a.apparent_temperature === 'number' ? Math.round(a.apparent_temperature * 10) / 10 : curTemp,
        humidity: typeof a.humidity === 'number' ? Math.round(a.humidity) : '--',
        wind_mph: typeof a.wind_speed === 'number' ? Math.round(a.wind_speed * 10) / 10 : '--',
        wind_gust_mph: typeof a.wind_gust_speed === 'number' ? Math.round(a.wind_gust_speed * 10) / 10 : null,
        condition: curCond,
        icon: iconForCondition(curCond),
      },
      today: {
        high_f: firstDaily.temperature != null ? Math.round(Number(firstDaily.temperature)) : '--',
        low_f: firstDaily.templow != null ? Math.round(Number(firstDaily.templow)) : '--',
        precip_prob_max: firstDaily.precipitation_probability != null ? Math.round(Number(firstDaily.precipitation_probability)) : 0,
        condition: firstDaily.condition || curCond,
        icon: iconForCondition(firstDaily.condition || curCond),
      },
      hourly,
      hourly_24h: hourly,
      daily,
    });
  }

  /**
   * Fetches unified weather with a 60s TTL cache and in-flight deduplication.
   * Fallback chain: `weather_hub` -> `school_hub` -> HA `weather.forecast_home` -> stale cache.
   */
  async function fetchWeather(hass, { force = false } = {}) {
    if (!force && _cache.data && (Date.now() - _cache.ts < CACHE_TTL_MS)) {
      return _cache.data;
    }
    if (!force && _cache.pending) {
      return _cache.pending;
    }

    _cache.pending = (async () => {
      try {
        for (const action of ['weather_hub', 'school_hub']) {
          try {
            let json = null;
            if (window.HubApi && typeof window.HubApi.get === 'function') {
              json = await window.HubApi.get(action, { cmd: 'status' });
            } else {
              const resp = await fetch(`/api/home_hub/status?action=${action}&cmd=status&_t=${Date.now()}`);
              if (resp.ok) {
                json = await resp.json();
              }
            }
            if (json && json.ok && json.weather) {
              const norm = _normalizeWeather(json.weather);
              if (norm) {
                _cache.data = norm;
                _cache.ts = Date.now();
                return norm;
              }
            }
          } catch (_) {}
        }

        const haData = await _buildHaFallback(hass);
        if (haData) {
          _cache.data = haData;
          _cache.ts = Date.now();
          return haData;
        }
        return _cache.data || null;
      } finally {
        _cache.pending = null;
      }
    })();

    return _cache.pending;
  }

  /** Clears cached weather data so the next `fetch()` call queries the backend immediately. */
  function invalidateCache() {
    _cache.data = null;
    _cache.ts = 0;
  }

  // ===========================================================================
  // 4. Component Styles
  // ===========================================================================
  const WEATHER_CSS = `
    :host {
      display: block;
      width: 100%;
      min-width: 0;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", "Segoe UI", Roboto, sans-serif;
      color: var(--ht-text, #f8fafc);
      box-sizing: border-box;
      -webkit-font-smoothing: antialiased;
    }
    * { box-sizing: border-box; }

    .hw-wrap {
      display: flex;
      flex-direction: column;
      gap: 13px;
      width: 100%;
      min-width: 0;
    }
    :host([mode="panel"]) .hw-wrap {
      background-color: #0e1628;
      background-image: var(--ht-surface, linear-gradient(165deg, rgba(18, 28, 49, 0.97), rgba(10, 15, 28, 0.99)));
      border: 1px solid var(--ht-border, rgba(148, 163, 184, 0.2));
      border-top: 3px solid var(--ht-accent, #38bdf8);
      border-radius: 22px;
      padding: 20px;
      gap: 15px;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
      overflow: hidden;
    }
    @media (min-width: 1440px) {
      :host([mode="panel"]) .hw-wrap {
        padding: 24px;
        gap: 18px;
      }
    }
    @media (max-width: 680px) {
      :host([mode="panel"]) .hw-wrap {
        padding: 13px 12px;
        border-radius: 18px;
        gap: 11px;
      }
    }

    .panel-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 10px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .panel-header > div:first-child { min-width: 0; flex: 1; }
    .panel-eyebrow {
      font-size: 10.5px;
      font-weight: 800;
      letter-spacing: 0.07em;
      color: #94a3b8;
      overflow-wrap: anywhere;
    }
    .panel-title {
      margin: 3px 0 0;
      font-size: 20px;
      font-weight: 800;
      color: #ffffff;
      line-height: 1.25;
      overflow-wrap: anywhere;
    }
    @media (max-width: 680px) {
      .panel-title { font-size: 17px; }
    }
    .weather-loc-badge {
      background: rgba(56, 189, 248, 0.16);
      color: #38bdf8;
      border: 1px solid rgba(56, 189, 248, 0.35);
      padding: 5px 11px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 800;
      flex-shrink: 0;
    }
    .modal-loc-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 6px 10px;
      min-width: 0;
    }
    .modal-loc-bar .weather-loc-badge {
      max-width: 100%;
      flex-shrink: 1;
      line-height: 1.3;
      overflow-wrap: anywhere;
    }
    .modal-station-lbl {
      font-size: 11px;
      font-weight: 700;
      color: #94a3b8;
      letter-spacing: 0.02em;
      overflow-wrap: anywhere;
    }

    /* Hero Card */
    .weather-hero-card {
      width: 100%;
      min-width: 0;
      background-color: #101c33;
      background-image: linear-gradient(135deg, rgba(14, 165, 233, 0.18), rgba(14, 21, 37, 0.98));
      border: 1px solid rgba(56, 189, 248, 0.35);
      border-radius: 18px;
      padding: 16px 18px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 14px;
    }
    :host([mode="modal"]) .weather-hero-card {
      border-radius: 16px;
      padding: 13px 15px;
      gap: 12px;
      background-image: linear-gradient(145deg, rgba(56, 189, 248, 0.16), rgba(30, 41, 59, 0.65));
      border-color: rgba(56, 189, 248, 0.30);
    }
    .wh-main {
      display: flex;
      align-items: center;
      gap: 14px;
      min-width: 0;
    }
    .wh-icon { font-size: 46px; flex-shrink: 0; line-height: 1; }
    :host([mode="modal"]) .wh-icon { font-size: 38px; }
    .wh-temp {
      font-size: 38px;
      font-weight: 900;
      line-height: 1;
      color: #ffffff;
    }
    :host([mode="modal"]) .wh-temp { font-size: 30px; }
    .wh-temp small { font-size: 20px; color: #7dd3fc; }
    :host([mode="modal"]) .wh-temp small { font-size: 16px; }
    .wh-cond { font-size: 13px; color: #cbd5e1; margin-top: 4px; font-weight: 600; }
    .wh-stats {
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 12px;
      color: #94a3b8;
      min-width: 0;
    }
    .wh-stat-row {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .wh-stat-row strong { color: #f8fafc; }
    @media (max-width: 680px) {
      .weather-hero-card { padding: 13px; gap: 10px; }
      .wh-icon { font-size: 36px; }
      .wh-temp { font-size: 30px; }
      .wh-stats { width: 100%; font-size: 11.5px; }
    }

    .section-label {
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.07em;
      color: #94a3b8;
      margin-top: 2px;
      text-transform: uppercase;
    }

    /* School Windows */
    .school-windows-grid {
      width: 100%;
      min-width: 0;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
    }
    .sw-card {
      min-width: 0;
      background: #0a101e;
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 15px;
      padding: 12px;
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 3px;
      overflow: hidden;
    }
    .sw-card.morning { border-top: 2.5px solid #fbbf24; }
    .sw-card.recess { border-top: 2.5px solid #38bdf8; }
    .sw-card.afternoon { border-top: 2.5px solid #34d399; }
    .sw-tag { font-size: 10px; font-weight: 900; color: #94a3b8; }
    .sw-time { font-size: 11.5px; font-weight: 700; color: #cbd5e1; }
    .sw-center { display: flex; align-items: center; gap: 6px; margin: 4px 0 2px; }
    .sw-ic { font-size: 24px; }
    .sw-t { font-size: 22px; font-weight: 900; color: #ffffff; }
    .sw-cond { font-size: 12px; font-weight: 700; color: #e2e8f0; }
    .sw-meta { font-size: 10.5px; color: #64748b; }
    @media (max-width: 680px) {
      .school-windows-grid { gap: 7px; }
      .sw-card { padding: 9px 6px; }
      .sw-tag { font-size: 8.5px; }
      .sw-time { font-size: 10px; }
      .sw-ic { font-size: 18px; }
      .sw-t { font-size: 16px; }
      .sw-cond { font-size: 10.5px; }
      .sw-meta { font-size: 9px; }
    }

    /* Outfit Advisor */
    .outfit-grid {
      width: 100%;
      min-width: 0;
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }
    .outfit-card {
      min-width: 0;
      background: #0a101e;
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 14px;
      padding: 11px 13px;
      display: flex;
      align-items: center;
      gap: 12px;
      overflow: hidden;
    }
    .outfit-card > div:last-child { min-width: 0; flex: 1; }
    .oc-icon {
      width: 40px;
      height: 40px;
      border-radius: 11px;
      background: rgba(56, 189, 248, 0.14);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 22px;
      flex-shrink: 0;
    }
    .oc-title { font-size: 13px; font-weight: 800; color: #f8fafc; overflow-wrap: anywhere; }
    .oc-detail { font-size: 11.5px; color: #94a3b8; margin-top: 2px; overflow-wrap: anywhere; }
    @media (max-width: 680px) {
      .outfit-grid { grid-template-columns: minmax(0, 1fr); gap: 8px; }
    }

    .section-head-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: 2px;
    }
    .section-head-row .section-label { margin-top: 0; }
    .hw-range-btn {
      appearance: none;
      border: 1px solid rgba(56, 189, 248, 0.35);
      background: rgba(56, 189, 248, 0.14);
      color: #7dd3fc;
      border-radius: 999px;
      padding: 3px 10px;
      font-size: 10.5px;
      font-weight: 800;
      cursor: pointer;
      white-space: nowrap;
      transition: all 0.14s ease;
    }
    .hw-range-btn:hover {
      background: rgba(56, 189, 248, 0.24);
      color: #ffffff;
    }
    @media (max-width: 680px) {
      .hw-range-btn { display: none; }
    }

    /* Hourly Strip (mobile horizontal swipe; desktop clean auto-fit grid — zero horizontal scrollbar!) */
    .hourly-scroll {
      width: 100%;
      max-width: 100%;
      min-width: 0;
      display: flex;
      gap: 7px;
      overflow-x: auto;
      padding-bottom: 4px;
      scrollbar-width: none;
      -webkit-overflow-scrolling: touch;
    }
    .hourly-scroll::-webkit-scrollbar { display: none; }
    .hour-pill {
      flex: 0 0 62px;
      min-width: 62px;
      background: #0a101e;
      border: 1px solid rgba(148, 163, 184, 0.18);
      border-radius: 13px;
      padding: 8px 6px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 3px;
    }
    @media (min-width: 681px) {
      .hourly-scroll {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(68px, 1fr));
        overflow-x: visible;
        padding-bottom: 0;
      }
      .hour-pill {
        flex: none;
        min-width: 0;
        width: 100%;
      }
      .hourly-scroll.hw-compact-12 .hour-pill:nth-child(n + 13) {
        display: none;
      }
    }
    :host([mode="modal"]) .hour-pill {
      background: rgba(255, 255, 255, 0.05);
      border-color: rgba(148, 163, 184, 0.16);
    }
    .hour-pill.bus-hour {
      background: rgba(245, 158, 11, 0.16);
      border-color: rgba(245, 158, 11, 0.45);
    }
    .hp-lbl { font-size: 10.5px; font-weight: 800; color: #94a3b8; white-space: nowrap; }
    .hp-bus-tag { font-size: 10px; }
    .hp-ic { font-size: 18px; line-height: 1.1; }
    .hp-temp { font-size: 13.5px; font-weight: 900; color: #ffffff; }
    .hp-pop { font-size: 10px; font-weight: 700; color: #38bdf8; }

    /* Daily List */
    .daily-list {
      width: 100%;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .daily-row {
      width: 100%;
      min-width: 0;
      background: #0a101e;
      border: 1px solid rgba(148, 163, 184, 0.14);
      border-radius: 11px;
      padding: 8px 13px;
      display: grid;
      grid-template-columns: minmax(0, 1.05fr) minmax(0, 1.55fr) minmax(0, 0.7fr) minmax(0, 0.9fr);
      align-items: center;
      gap: 6px;
      font-size: 12.5px;
    }
    :host([mode="modal"]) .daily-row {
      background: rgba(255, 255, 255, 0.045);
    }
    .dr-day {
      font-weight: 800;
      color: #f8fafc;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .daily-row:first-child .dr-day { color: #7dd3fc; }
    .dr-cond {
      color: #cbd5e1;
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .dr-pop { color: #38bdf8; font-weight: 700; text-align: right; white-space: nowrap; }
    .dr-temps { text-align: right; color: #ffffff; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .dr-temps strong { color: #fde68a; }
    .dr-temps small { color: #94a3b8; }
    @media (max-width: 680px) {
      .daily-row { padding: 7px 10px; font-size: 11.5px; }
    }
    .hw-empty {
      text-align: center;
      padding: 20px 12px;
      color: #94a3b8;
      font-size: 13px;
      font-weight: 700;
    }
  `;

  // ===========================================================================
  // 5. <hub-weather> Shadow DOM Web Component
  // ===========================================================================
  /**
   * Reusable theme-aware weather card supporting `mode="modal"` (Overview) and
   * `mode="panel"` (School Hub) with configurable section visibility attributes.
   */
  class HubWeatherElement extends HTMLElement {
    static get observedAttributes() {
      return ['mode', 'show-header', 'show-location', 'show-windows', 'show-outfit', 'show-hourly', 'show-daily', 'hourly-source', 'location-badge'];
    }

    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._hass = null;
      this._data = null;
      this._explicitData = false;
      this._loading = false;
      this._props = {};
      this._showFull24h = false;
      this.shadowRoot.innerHTML = `<style>${WEATHER_CSS}</style><div class="hw-wrap" id="hwWrap"></div>`;
      this._wrap = this.shadowRoot.getElementById('hwWrap');
    }

    connectedCallback() {
      this._maybeFetch().catch(() => {});
      this._render();
    }

    attributeChangedCallback() {
      this._render();
    }

    /** Resolves a boolean option with precedence: explicit JS property -> HTML attribute -> fallback. */
    _boolOpt(propKey, attrName, fallback) {
      if (typeof this._props[propKey] === 'boolean') return this._props[propKey];
      if (this.hasAttribute(attrName)) {
        const v = this.getAttribute(attrName);
        return v !== 'false' && v !== '0';
      }
      return fallback;
    }

    get mode() {
      return this._props.mode || this.getAttribute('mode') || 'panel';
    }
    set mode(v) {
      this._props.mode = v;
      if (v) this.setAttribute('mode', v);
      this._render();
    }

    get showHeader() { return this._boolOpt('showHeader', 'show-header', this.mode === 'panel'); }
    set showHeader(v) { this._props.showHeader = Boolean(v); this._render(); }

    get showLocation() { return this._boolOpt('showLocation', 'show-location', this.mode === 'modal'); }
    set showLocation(v) { this._props.showLocation = Boolean(v); this._render(); }

    get showWindows() { return this._boolOpt('showWindows', 'show-windows', false); }
    set showWindows(v) { this._props.showWindows = Boolean(v); this._render(); }

    get showOutfit() { return this._boolOpt('showOutfit', 'show-outfit', false); }
    set showOutfit(v) { this._props.showOutfit = Boolean(v); this._render(); }

    get showHourly() { return this._boolOpt('showHourly', 'show-hourly', true); }
    set showHourly(v) { this._props.showHourly = Boolean(v); this._render(); }

    get showDaily() { return this._boolOpt('showDaily', 'show-daily', true); }
    set showDaily(v) { this._props.showDaily = Boolean(v); this._render(); }

    get hourlySource() {
      return this._props.hourlySource || this.getAttribute('hourly-source') || (this.mode === 'modal' ? '24h' : 'school');
    }
    set hourlySource(v) { this._props.hourlySource = v; this._render(); }

    get locationBadge() {
      return this._props.locationBadge != null ? this._props.locationBadge : (this.getAttribute('location-badge') || '');
    }
    set locationBadge(v) { this._props.locationBadge = v; this._render(); }

    get data() { return this._data; }
    set data(val) {
      // Mark data as caller-owned so auto-fetching on `hass` updates won't overwrite injected payloads.
      this._explicitData = Boolean(val);
      this._data = val ? _normalizeWeather(val) : null;
      this._loading = false;
      this._render();
    }

    get hass() { return this._hass; }
    set hass(val) {
      this._hass = val;
      if (!this._explicitData && !this._data) {
        this._maybeFetch().catch(() => {});
      }
    }

    async refresh(force = true) {
      if (this._explicitData) return this._data;
      this._loading = true;
      this._render();
      try {
        const res = await fetchWeather(this._hass, { force });
        if (res) this._data = res;
      } finally {
        this._loading = false;
        this._render();
      }
      return this._data;
    }

    async _maybeFetch() {
      if (this._explicitData || this._loading || this._data) return;
      if (!this.isConnected && !this._hass) return;
      this._loading = true;
      this._render();
      try {
        const res = await fetchWeather(this._hass, { force: false });
        if (!this._explicitData && res) {
          this._data = res;
        }
      } finally {
        this._loading = false;
        this._render();
      }
    }

    /** Re-renders all enabled weather sections while preserving horizontal hourly strip scroll position. */
    _render() {
      if (!this._wrap) return;
      const prevHourlyLeft = this._wrap.querySelector('.hourly-scroll')?.scrollLeft || 0;

      if (!this._data) {
        this._wrap.innerHTML = this._loading
          ? `<div class="hw-empty">Loading weather forecast…</div>`
          : `<div class="hw-empty">Forecast data unavailable right now.</div>`;
        return;
      }

      const w = this._data;
      const cur = w.current || {};
      const today = w.today || {};
      const sw = w.school_windows || {};
      const amW = sw.morning_bus || {};
      const recW = sw.recess || {};
      const pmW = sw.afternoon_bus || {};
      const outfits = Array.isArray(w.outfit_advisor) ? w.outfit_advisor : [];
      const use24h = this.hourlySource === '24h';
      const hourly = use24h
        ? ((w.hourly_24h && w.hourly_24h.length) ? w.hourly_24h : (w.hourly || []))
        : ((w.hourly && w.hourly.length) ? w.hourly : (w.hourly_24h || []));
      const daily = Array.isArray(w.daily) ? w.daily : [];

      const badgeTxt = this.locationBadge || w.location || 'Local Area';
      const isModal = this.mode === 'modal';

      const headerHtml = this.showHeader ? `
        <div class="panel-header">
          <div>
            <div class="panel-eyebrow">${esc(w.station || 'LOCAL WEATHER FORECAST')}</div>
            <h2 class="panel-title">🌤️ School Day Weather &amp; Bus Stop Forecast</h2>
          </div>
          <span class="weather-loc-badge">📍 ${esc(badgeTxt)}</span>
        </div>
      ` : '';

      const modalLocHtml = (!this.showHeader && this.showLocation && (badgeTxt || w.station)) ? `
        <div class="modal-loc-bar">
          ${badgeTxt ? `<span class="weather-loc-badge">📍 ${esc(badgeTxt)}</span>` : ''}
          ${w.station ? `<span class="modal-station-lbl">${esc(w.station)}</span>` : ''}
        </div>
      ` : '';

      const sunHtml = (today.sunrise && today.sunset)
        ? ` · 🌅 ${esc(today.sunrise)} / 🌇 ${esc(today.sunset)}`
        : '';
      const gustHtml = cur.wind_gust_mph != null ? ` (Gusts ${esc(cur.wind_gust_mph)} mph)` : '';
      const heroHtml = `
        <div class="weather-hero-card">
          <div class="wh-main">
            <div class="wh-icon">${esc(cur.icon || iconForCondition(cur.condition))}</div>
            <div>
              <div class="wh-temp">${esc(cur.temp_f)}<small>°F</small></div>
              <div class="wh-cond">${esc(cur.condition)}${cur.feels_like_f != null && cur.feels_like_f !== '--' ? ` · Feels Like <strong>${esc(cur.feels_like_f)}°F</strong>` : ''}</div>
            </div>
          </div>
          <div class="wh-stats">
            <div class="wh-stat-row">
              <span>${isModal ? '📈 High / Low:' : '📈 High / Low Today:'}</span>
              <strong>${esc(today.high_f)}°F / ${esc(today.low_f)}°F</strong>
            </div>
            <div class="wh-stat-row">
              <span>🌧️ Precip Chance:</span>
              <strong>${esc(today.precip_prob_max)}%</strong>
            </div>
            <div class="wh-stat-row">
              <span>💨 Wind:</span>
              <strong>${esc(cur.wind_mph)} mph${gustHtml}</strong>
            </div>
            <div class="wh-stat-row">
              <span>💧 Humidity${sunHtml ? ' / Sun' : ''}:</span>
              <strong>${esc(cur.humidity)}%${sunHtml}</strong>
            </div>
          </div>
        </div>
      `;

      const windowsHtml = this.showWindows ? `
        <div class="section-label">⏰ SCHOOL DAY WEATHER WINDOWS</div>
        <div class="school-windows-grid">
          <div class="sw-card morning">
            <div class="sw-tag">🌅 MORNING BUS STOP</div>
            <div class="sw-time">${esc(amW.time || '7:45 AM')}</div>
            <div class="sw-center">
              <span class="sw-ic">${esc(amW.icon || '🌤️')}</span>
              <span class="sw-t">${esc(amW.temp_f)}°F</span>
            </div>
            <div class="sw-cond">${esc(amW.condition)}</div>
            <div class="sw-meta">Feels ${esc(amW.feels_like_f)}°F · ☔ ${esc(amW.precip_prob)}% · 💨 ${esc(amW.wind_mph)} mph</div>
          </div>
          <div class="sw-card recess">
            <div class="sw-tag">🛝 MIDDAY / RECESS</div>
            <div class="sw-time">${esc(recW.time || '12:00 PM')}</div>
            <div class="sw-center">
              <span class="sw-ic">${esc(recW.icon || '☀️')}</span>
              <span class="sw-t">${esc(recW.temp_f)}°F</span>
            </div>
            <div class="sw-cond">${esc(recW.condition)}</div>
            <div class="sw-meta">Feels ${esc(recW.feels_like_f)}°F · ☔ ${esc(recW.precip_prob)}% · 💨 ${esc(recW.wind_mph)} mph</div>
          </div>
          <div class="sw-card afternoon">
            <div class="sw-tag">🏡 AFTERNOON DROP-OFF</div>
            <div class="sw-time">${esc(pmW.time || '3:08 PM')}</div>
            <div class="sw-center">
              <span class="sw-ic">${esc(pmW.icon || '🌤️')}</span>
              <span class="sw-t">${esc(pmW.temp_f)}°F</span>
            </div>
            <div class="sw-cond">${esc(pmW.condition)}</div>
            <div class="sw-meta">Feels ${esc(pmW.feels_like_f)}°F · ☔ ${esc(pmW.precip_prob)}% · 💨 ${esc(pmW.wind_mph)} mph</div>
          </div>
        </div>
      ` : '';

      const outfitHtml = (this.showOutfit && outfits.length) ? `
        <div class="section-label">🎒 WHAT TO WEAR TO THE BUS STOP TODAY</div>
        <div class="outfit-grid">
          ${outfits.map((item) => `
            <div class="outfit-card">
              <div class="oc-icon">${esc(item.icon || '🧥')}</div>
              <div>
                <div class="oc-title">${esc(item.title)}</div>
                <div class="oc-detail">${esc(item.detail)}</div>
              </div>
            </div>
          `).join('')}
        </div>
      ` : '';

      const canToggle24h = Boolean(use24h && hourly.length > 12);
      const compact12 = Boolean(canToggle24h && !this._showFull24h);
      const hourlyHtml = (this.showHourly && hourly.length) ? `
        <div class="section-head-row">
          <div class="section-label">${use24h ? '🕒 TODAY · HOURLY FORECAST' : '🕒 HOUR-BY-HOUR SCHOOL DAY TIMELINE (6 AM – 6 PM)'}</div>
          ${canToggle24h ? `<button type="button" class="hw-range-btn" id="hwToggle24h">${this._showFull24h ? 'Show 12h ▲' : `Show All ${hourly.length}h ▼`}</button>` : ''}
        </div>
        <div class="hourly-scroll${compact12 ? ' hw-compact-12' : ''}">
          ${hourly.map((h) => `
            <div class="hour-pill ${h.is_bus_hour ? 'bus-hour' : ''}" title="${esc(h.condition)}">
              <span class="hp-lbl">${esc(h.label)}</span>
              ${h.is_bus_hour ? '<span class="hp-bus-tag">🚌</span>' : ''}
              <span class="hp-ic">${esc(h.icon || iconForCondition(h.condition))}</span>
              <span class="hp-temp">${esc(h.temp_f)}°</span>
              <span class="hp-pop">${use24h ? (h.precip_prob >= 10 ? `💧${esc(h.precip_prob)}%` : '') : `${esc(h.precip_prob)}%`}</span>
            </div>
          `).join('')}
        </div>
      ` : '';

      const dailyHtml = (this.showDaily && daily.length) ? `
        <div class="section-label">${isModal ? '📅 7-DAY FORECAST' : '📅 7-DAY SCHOOL WEEK OUTLOOK'}</div>
        <div class="daily-list">
          ${daily.map((d) => `
            <div class="daily-row">
              <span class="dr-day">${esc(d.day_name)}</span>
              <span class="dr-cond"><span>${esc(d.icon || iconForCondition(d.condition))}</span> ${esc(d.condition)}</span>
              <span class="dr-pop">${d.precip_prob > 0 ? `☔ ${esc(d.precip_prob)}%` : '☀️ 0%'}</span>
              <span class="dr-temps"><strong>${esc(d.high_f)}°</strong> <small>/ ${esc(d.low_f)}°</small></span>
            </div>
          `).join('')}
        </div>
      ` : '';

      this._wrap.innerHTML = `${headerHtml}${modalLocHtml}${heroHtml}${windowsHtml}${outfitHtml}${hourlyHtml}${dailyHtml}`;
      const toggleBtn = this._wrap.querySelector('#hwToggle24h');
      if (toggleBtn) {
        toggleBtn.addEventListener('click', () => {
          this._showFull24h = !this._showFull24h;
          this._render();
        });
      }
      const nextHourly = this._wrap.querySelector('.hourly-scroll');
      if (nextHourly && prevHourlyLeft) nextHourly.scrollLeft = prevHourlyLeft;
    }
  }

  // ===========================================================================
  // 6. Custom Element Registration & Public API Export (window.HubWeather)
  // ===========================================================================
  if (window.HubCore && typeof window.HubCore.defineOrUpgrade === 'function') {
    window.HubCore.defineOrUpgrade('hub-weather', HubWeatherElement, HUB_WEATHER_VER, (el) => {
      // Refresh Shadow DOM stylesheet in-place when hot-upgrading an already-mounted element.
      const st = el.shadowRoot && el.shadowRoot.querySelector('style');
      if (st && st.textContent !== WEATHER_CSS) st.textContent = WEATHER_CSS;
      if (typeof el._render === 'function') el._render();
    });
  } else {
    const Existing = customElements.get('hub-weather');
    if (!Existing) {
      customElements.define('hub-weather', HubWeatherElement);
    } else {
      for (const prop of Object.getOwnPropertyNames(HubWeatherElement.prototype)) {
        if (prop === 'constructor') continue;
        const desc = Object.getOwnPropertyDescriptor(HubWeatherElement.prototype, prop);
        if (desc) {
          try { Object.defineProperty(Existing.prototype, prop, desc); } catch (_) {}
        }
      }
    }
  }

  window.HubWeather = {
    version: HUB_WEATHER_VER,
    fetch: fetchWeather,
    invalidateCache,
    formatCondition,
    iconForCondition,
    normalize: _normalizeWeather,
  };
})();
