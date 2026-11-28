/**
 * Home Hub — Privacy & Screenshot Mode Controller (hub-privacy.js) v5
 *
 * Load order: Core `extra_module` loaded after `hub-core.js` (`window.HubAccess`) and
 * `hub-profile.js` (`window.HubProfile`), and before `hub-settings-ui.js` (which renders
 * the Privacy Mode toggle and active indicator dot).
 *
 * Dedicated core module (`window.HubPrivacy`) that reversibly hides IP addresses,
 * MAC addresses, local/Tailscale hostnames, emails, GPS coordinates, street addresses,
 * geographic area/city/weather-station names, bus/route numbers, HA user IDs/UUIDs,
 * user avatar initials/photos, and personal/device names across ALL Home Assistant views
 * (custom Lovelace dashboards, Shadow DOM modals/widgets, ha-sidebar, and built-in HA
 * Settings/History/Profile pages) for safe screenshot sharing.
 *
 * Design principles:
 *  - Zero overhead when OFF (no timers, no MutationObservers, no DOM walks)
 *  - 100% non-destructive & reversible via WeakMap snapshots (never mutates <input>.value)
 *  - Dynamically discovers user/person/calendar/location names from live `hass` (no hardcoded surnames)
 *  - Per-browser `localStorage` persistence (`hub_privacy_mode_v1`) + cross-tab `storage` sync
 */
(() => {
  const HUB_PRIVACY_VER = 5;
  if (window.__hubPrivacyVer && window.__hubPrivacyVer >= HUB_PRIVACY_VER && window.HubPrivacy) {
    return;
  }
  window.__hubPrivacyVer = HUB_PRIVACY_VER;

  if (typeof window.__hubPrivacyCleanup === 'function') {
    try { window.__hubPrivacyCleanup(); } catch (_) {}
  }

  // === Storage & Blur Stylesheet Constants ===

  const STORAGE_KEY = 'hub_privacy_mode_v1';
  const BLUR_STYLE_ID = 'hub-privacy-blur-css';
  const BLUR_CSS = `
    [data-hub-privacy-blur="1"] {
      filter: blur(6px) !important;
      transition: filter 0.14s ease !important;
    }
    input[data-hub-privacy-blur="1"]:focus,
    textarea[data-hub-privacy-blur="1"]:focus {
      filter: none !important;
    }
  `;

  // === Regex Redaction Rules & Semantic Mask Catalog ===

  // Generic UI / HA words that must never be treated as personal names during auto-discovery
  const NAME_STOPWORDS = new Set([
    'home', 'house', 'smart', 'hub', 'admin', 'user', 'users', 'guest', 'guests',
    'family', 'person', 'people', 'owner', 'member', 'system', 'device', 'devices',
    'sensor', 'switch', 'light', 'lights', 'tesla', 'model', 'iphone', 'ipad',
    'watch', 'apple', 'macbook', 'laptop', 'desktop', 'phone', 'tablet', 'echo',
    'school', 'office', 'kitchen', 'bedroom', 'garage', 'basement', 'upstairs',
    'downstairs', 'living', 'dining', 'master', 'main', 'front', 'back', 'side',
    'north', 'south', 'east', 'west', 'default', 'auto', 'none', 'null', 'true',
    'false', 'away', 'not', 'the', 'and', 'for', 'with', 'from', 'local', 'gmail',
    'yahoo', 'outlook', 'icloud', 'email', 'mail', 'calendar', 'holidays', 'birthdays',
    'household', 'work', 'zone', 'room', 'hallway', 'laundry', 'bath', 'bathroom',
    'playroom', 'patio', 'porch', 'driveway', 'yard', 'attic', 'closet', 'foyer',
  ]);

  // Pattern matchers (strictly ordered & bounded to avoid false positives on versions/clocks)
  // 1. IPv4 with optional /CIDR and/or :port (rejects v1.2.3.4 and octets > 255)
  const IPV4_RE = /(?<![vV\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\/(?:3[0-2]|[12]?\d))?(?::\d{1,5})?(?![\d.])/g;

  // 2. IPv6 (compressed :: or 4+ hex groups; skips plain HH:MM:SS timestamps)
  const IPV6_RE = /\b(?:(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{0,4}|::(?:[0-9a-fA-F]{1,4}:){0,5}[0-9a-fA-F]{1,4})(?:\/\d{1,3})?\b/g;

  // 3. MAC address (6 hex octets separated by : or -)
  const MAC_RE = /\b(?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}\b/g;

  // 4. Email addresses (bounded RFC lengths, non-overlapping labels — linear time)
  const EMAIL_RE = /\b[A-Za-z0-9._%+-]{2,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,6}\.[A-Za-z]{2,24}\b/g;

  // 5. Tailscale MagicDNS & private LAN hostnames (bounded label count — linear time)
  const HOST_TLD_RE = /\b[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?){0,6}\.(ts\.net|local|lan|home\.arpa)\b/gi;

  // 6. OS user directory paths (e.g. C:\Users\name\..., /Users/name/..., /home/name/...)
  const USER_PATH_RE = /((?:[A-Za-z]:\\Users\\|\/(?:Users|home)\/))([^\\/\s"'<>|]{1,128})/g;

  // 7. Exact GPS coordinate pairs (e.g. 40.71280, -74.00600)
  const GPS_COORDS_RE = /\b-?\d{1,2}\.\d{4,7}\s{0,4},\s{0,4}-?\d{1,3}\.\d{4,7}\b/g;

  // 8. US-style street addresses — numbered (123 Oak Dr) and bare (Oak Dr, Maple Rd)
  const STREET_SUFFIX = '(?:Dr|Rd|St|Ave|Ln|Ct|Blvd|Way|Pl|Cir|Pkwy|Hwy|Trl|Ter|Loop|Drive|Road|Street|Avenue|Lane|Court|Boulevard|Place|Circle|Parkway|Highway|Trail|Terrace)';
  const STREET_ADDR_RE = new RegExp(
    `\\b\\d{1,5}\\s{1,4}[A-Z][a-zA-Z0-9.'-]{1,30}(?:\\s{1,4}[A-Z][a-zA-Z0-9.'-]{1,30}){0,2}\\s{1,4}${STREET_SUFFIX}\\b\\.?`,
    'g'
  );
  const BARE_STREET_RE = new RegExp(
    `\\b(?!(?:One|Two|No|My|Any|Right|Left|Long|Short|Best|Fast|Easy|Hard|Same|This|That|All|Each|Every|Full|Half|New|Old|First|Second|Third|Next|Last|Main|Side|Front|Back|High|Low|Up|Down)\\b)[A-Z][a-zA-Z.'-]{2,20}\\s{1,4}(?:Dr|Rd|Ave|Ln|Ct|Blvd|Pkwy|Hwy|Trl|Ter|Cir|Drive|Road|Avenue|Lane|Court|Boulevard|Parkway|Highway|Trail|Terrace)\\b\\.?`,
    'g'
  );

  // 9. Bus / Route / Run numbers (e.g. Bus 241, BUS 288, Bus #42A, Route 14)
  const BUS_NUM_RE = /\b(Bus|Route|Run)(\s{0,4}(?:#\s{0,4})?)(?:[A-Z]?\d{1,5}[A-Z]?)\b/gi;

  // 10. NWS weather station labels & ICAO airport station codes (e.g. NWS Local (KJFK), (KJFK))
  const NWS_STATION_RE = /\bNWS\s{1,4}[A-Za-z][A-Za-z.'-]{0,20}(?:\s{1,2}[A-Za-z.'-]{1,16}){0,3}\s{0,4}\([A-Z0-9]{3,5}\)/gi;
  const NWS_CITY_RE = /\bNWS\s{1,4}(?!Local\b)[A-Za-z][A-Za-z.'-]{2,22}\b/gi;
  const ICAO_PAREN_RE = /\((?:K|P|C)[A-Z]{3}\)/g;

  // 11. Geographic areas: City/Town, ST [ZIP], City ST, ZIP codes, and local area/school/district tokens
  const US_STATE_CODES = '(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)';
  const CITY_WORD = "[A-Z][a-zA-Z.'-]{1,24}";
  const CITY_NAME = `${CITY_WORD}(?:\\s{1,3}${CITY_WORD}){0,2}`;
  const CITY_STATE_RE = new RegExp(
    `\\b${CITY_NAME}(?:\\s{0,2}\\/\\s{0,2}${CITY_NAME}){0,2},\\s{0,3}${US_STATE_CODES}(?:\\s{1,3}\\d{5}(?:-\\d{4})?)?\\b`,
    'g'
  );
  const ZIP_LABELED_RE = /\b(ZIP(?:\s{0,4}Code)?\s{0,4}(?:[:#]\s{0,4})?)\d{5}(?:-\d{4})?\b/gi;
  function getDynamicAreaPlaceRegex() {
    const rawPlaces = (window.HubProfile && window.HubProfile.getHousehold('privacy_area_places')) || [];
    const list = Array.isArray(rawPlaces) ? rawPlaces.map((s) => String(s || '').trim()).filter(Boolean) : [];
    const station = (window.HubProfile && window.HubProfile.getEnv('weather_station')) || '';
    if (station && !list.includes(station)) list.push(station);
    if (!list.length) return null;
    const sorted = [...new Set(list)].sort((a, b) => b.length - a.length);
    return new RegExp(
      `\\b(?:${sorted.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?:\\s{1,3}${US_STATE_CODES})?\\b`,
      'gi'
    );
  }

  // 12. Home Assistant 32-char hex User/Entry/Device IDs & standard UUIDs (linear-time, no lookaheads)
  const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
  const HEX_ID_RE = /\b[0-9a-f]{32}\b/gi;

  const COMPOUND_SUFFIX_PATTERN = '(?:_|Guest|WiFi|Wifi|Network|Home|Smart|iPhone|iPad|MacBook|Watch|Tesla|Laptop|Phone|Desktop|PC|Mac|Echo|Room|Tablet)';

  const SKIP_TEXT_PARENTS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA']);

  // Semantic element masks (applied to elements whose content is a hostname/device/credential/name/area)
  const SEMANTIC_MASK_MAP = {
    name: '••••',
    initials: '••',
    id: '••••••••••••••••',
    device: 'Device ••••',
    peer: 'Peer ••••',
    ip: '•••.•••.•••.•••',
    address: '••••••',
    area: 'Local Area',
    station: 'NWS LOCAL (••••)',
    bus: 'Bus •••',
    secret: '••••••',
    school: 'Elementary School',
    district: 'LOCAL SCHOOL DISTRICT',
  };

  // === Utility & Storage Helpers ===

  function isAsciiLetter(code) {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  }

  function trimNonLetters(raw) {
    const s = String(raw || '');
    let start = 0;
    let end = s.length;
    while (start < end && !isAsciiLetter(s.charCodeAt(start))) start += 1;
    while (end > start && !isAsciiLetter(s.charCodeAt(end - 1))) end -= 1;
    return s.slice(start, end);
  }

  function escapeRegex(s) {
    return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function isClockLike(str) {
    return /^\d{1,2}:\d{2}(?::\d{2})?$/.test(String(str || ''));
  }

  function readStoredEnabled() {
    try {
      return window.localStorage.getItem(STORAGE_KEY) === '1';
    } catch (_) {
      return false;
    }
  }

  function writeStoredEnabled(enabled) {
    try {
      window.localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
    } catch (_) {}
  }

  function getActiveHass(hassOverride = null) {
    if (hassOverride && (hassOverride.states || hassOverride.user || hassOverride.config)) {
      return hassOverride;
    }
    try {
      const ha = document.querySelector('home-assistant');
      if (ha && ha.hass) return ha.hass;
    } catch (_) {}
    return null;
  }

  // === Live HA Name Discovery & Redaction Engine ===

  /**
   * Dynamically collect sensitive personal / family / account names from live HA state.
   * Returns `{ fullNames: string[], tokens: string[] }` sorted longest-first.
   */
  function collectSensitiveNames(hassOverride = null) {
    const h = getActiveHass(hassOverride);
    const fullSet = new Set();
    const tokenSet = new Set();

    const addToken = (raw) => {
      const clean = trimNonLetters(raw);
      if (clean.length < 3) return;
      const low = clean.toLowerCase();
      if (NAME_STOPWORDS.has(low)) return;
      tokenSet.add(clean);
    };

    const addFullName = (raw) => {
      const clean = String(raw || '').trim();
      if (!clean) return;
      const parts = clean.split(/[\s_.-]+/).filter(Boolean);
      const keptParts = parts.filter((p) => {
        const c = trimNonLetters(p);
        return c.length >= 3 && !NAME_STOPWORDS.has(c.toLowerCase());
      });
      if (parts.length >= 2 && keptParts.length >= 2) {
        fullSet.add(clean);
      }
      for (const p of keptParts) {
        addToken(p);
      }
    };

    if (h) {
      // 1. Current HA user name
      if (h.user && h.user.name) {
        addFullName(h.user.name);
      }

      // 2. HA location name (if customized with a family name, e.g. "<Surname> Home")
      if (h.config && h.config.location_name) {
        const locWords = String(h.config.location_name).split(/[\s_.-]+/).filter(Boolean);
        for (const w of locWords) addToken(w);
      }

      // 3. All person.* entities (friendly_name + entity_id parts) and personal calendar emails
      const states = h.states && typeof h.states === 'object' ? h.states : {};
      for (const entityId of Object.keys(states)) {
        if (entityId.startsWith('person.')) {
          const st = states[entityId];
          if (st && st.attributes && st.attributes.friendly_name) {
            addFullName(st.attributes.friendly_name);
          }
          const slug = entityId.slice('person.'.length);
          for (const part of slug.split('_')) addToken(part);
        } else if (entityId.startsWith('calendar.')) {
          const slug = entityId.slice('calendar.'.length);
          if (/_(?:gmail|yahoo|outlook|hotmail|icloud)_com$/i.test(slug)) {
            const localPart = slug.replace(/_(?:gmail|yahoo|outlook|hotmail|icloud)_com$/i, '');
            if (localPart.length >= 4) tokenSet.add(localPart);
          }
          const st = states[entityId];
          const fname = st && st.attributes && st.attributes.friendly_name;
          if (fname && String(fname).includes('@')) {
            const prefix = String(fname).split('@')[0].trim();
            if (prefix.length >= 4) tokenSet.add(prefix);
          }
        }
      }
    }

    // Also include restricted user names if HubAccess exposes them before states finish loading
    if (window.HubAccess && typeof window.HubAccess.getCurrentUser === 'function') {
      try {
        const cu = window.HubAccess.getCurrentUser();
        if (cu && cu.name) addFullName(cu.name);
      } catch (_) {}
    }

    // Deduplicate case-insensitively and sort longest-first so full names match before sub-tokens
    const dedupSort = (set) => {
      const byLow = new Map();
      for (const v of set) {
        const low = v.toLowerCase();
        if (!byLow.has(low)) byLow.set(low, v);
      }
      return Array.from(byLow.values()).sort((a, b) => b.length - a.length);
    };

    return {
      fullNames: dedupSort(fullSet),
      tokens: dedupSort(tokenSet),
    };
  }

  /** Compile standalone, compound-device (e.g. `<Name>iPhone`), and snake-case regexes for discovered names. */
  function buildNameRegexes(nameInfo) {
    const fullNames = (nameInfo && nameInfo.fullNames) || [];
    const tokens = (nameInfo && nameInfo.tokens) || [];

    const fullRe = fullNames.length
      ? new RegExp(`\\b(?:${fullNames.map(escapeRegex).join('|')})\\b`, 'gi')
      : null;

    const tokenAlt = tokens.length ? tokens.map(escapeRegex).join('|') : '';
    const tokenStandaloneRe = tokenAlt
      ? new RegExp(`(?<![a-zA-Z0-9])(?:${tokenAlt})(?![a-zA-Z0-9])`, 'gi')
      : null;
    const tokenCompoundRe = tokenAlt
      ? new RegExp(`(?<![a-zA-Z0-9])(?:${tokenAlt})s?(?=${COMPOUND_SUFFIX_PATTERN})`, 'gi')
      : null;
    const tokenSnakeRe = tokenAlt
      ? new RegExp(`(?<=^|[._-])(?:${tokenAlt})s?(?=[._-]|$)`, 'gi')
      : null;

    return { fullRe, tokenStandaloneRe, tokenCompoundRe, tokenSnakeRe };
  }

  /**
   * Apply all deterministic redaction passes in strict precedence order
   * (paths/emails/MACs before IPs, locations/IDs before dynamic name tokens) to prevent partial-match artifacts.
   */
  function redactStringWithRules(rawText, nameRegexes) {
    if (rawText == null) return '';
    const src = String(rawText);
    if (!src || !src.trim()) return src;

    let out = src;

    // 1. OS user paths
    out = out.replace(USER_PATH_RE, '$1••••');

    // 2. Email addresses
    out = out.replace(EMAIL_RE, '••••@••••.•••');

    // 3. MAC addresses (must run before IPv6 so 6-octet MACs render as MAC mask)
    out = out.replace(MAC_RE, '••:••:••:••:••:••');

    // 4. IPv4 addresses (preserving optional /CIDR and :port structure masked)
    out = out.replace(IPV4_RE, (match) => {
      let rep = '•••.•••.•••.•••';
      if (match.includes('/')) rep += '/••';
      if (match.includes(':')) rep += ':••••';
      return rep;
    });

    // 5. IPv6 addresses
    out = out.replace(IPV6_RE, (match) => {
      if (isClockLike(match)) return match;
      // Require either '::' or at least 3 colons or hex letters [a-f] to avoid false positives
      const colons = (match.match(/:/g) || []).length;
      if (!match.includes('::') && colons < 3 && !/[a-fA-F]/.test(match)) return match;
      return '••••:••••:••••:••••';
    });

    // 6. Tailscale / private LAN hostnames
    out = out.replace(HOST_TLD_RE, (_m, tld) => `••••.${String(tld || 'local').toLowerCase()}`);

    // 7. Exact GPS coordinate pairs
    out = out.replace(GPS_COORDS_RE, '••.•••••, ••.•••••');

    // 8. Street addresses (numbered & bare)
    out = out.replace(STREET_ADDR_RE, '••••••');
    out = out.replace(BARE_STREET_RE, '••••••');

    // 9. Bus / Route / Run numbers
    out = out.replace(BUS_NUM_RE, '$1$2•••');

    // 10. NWS weather stations & ICAO airport station codes
    out = out.replace(NWS_STATION_RE, 'NWS Local (••••)');
    out = out.replace(NWS_CITY_RE, 'NWS Local');
    out = out.replace(ICAO_PAREN_RE, '(••••)');

    // 11. Geographic areas (City, ST [ZIP], ZIP codes, and user-configured local place names)
    out = out.replace(CITY_STATE_RE, '••••, ••');
    out = out.replace(ZIP_LABELED_RE, '$1•••••');
    const areaRe = getDynamicAreaPlaceRegex();
    if (areaRe) {
      out = out.replace(areaRe, '••••');
    }

    // 12. UUIDs & 32-char hex HA User/Entry/Device IDs
    out = out.replace(UUID_RE, '••••••••-••••-••••-••••-••••••••••••');
    out = out.replace(HEX_ID_RE, (m) => (/[0-9]/.test(m) && /[a-f]/i.test(m) ? '••••••••••••••••' : m));

    // 13. Dynamically discovered personal/family names
    if (nameRegexes) {
      if (nameRegexes.fullRe) {
        out = out.replace(nameRegexes.fullRe, '••••');
      }
      if (nameRegexes.tokenCompoundRe) {
        out = out.replace(nameRegexes.tokenCompoundRe, '••••');
      }
      if (nameRegexes.tokenStandaloneRe) {
        out = out.replace(nameRegexes.tokenStandaloneRe, '••••');
      }
      if (nameRegexes.tokenSnakeRe) {
        out = out.replace(nameRegexes.tokenSnakeRe, '••••');
      }
    }

    return out;
  }

  /**
   * Determine if an element carries a semantic privacy mask (explicit `data-privacy-mask`
   * or built-in selector for known hostname/device/credential slots across views).
   */
  function resolveSemanticMask(el) {
    if (!el || el.nodeType !== 1) return null;

    const explicit = el.getAttribute && el.getAttribute('data-privacy-mask');
    if (explicit) {
      const key = String(explicit).trim().toLowerCase();
      if (key === 'blur') return { mode: 'blur' };
      return { mode: 'text', replacement: SEMANTIC_MASK_MAP[key] || '••••' };
    }

    const tag = el.tagName || '';
    const cls = el.classList;

    if (cls) {
      // User avatar initials & profile photos (Admin Hub + HA built-in ha-user-badge)
      if (cls.contains('initials')) {
        return { mode: 'text', replacement: '••' };
      }
      if (cls.contains('adm-avatar')) {
        if (el.querySelector && el.querySelector('img')) {
          return { mode: 'blur' };
        }
        return { mode: 'text', replacement: '••' };
      }
      if (cls.contains('picture') && el.getRootNode && el.getRootNode().host && el.getRootNode().host.tagName === 'HA-USER-BADGE') {
        return { mode: 'blur' };
      }

      // Guest Wi-Fi SSID & password values + QR code
      if (cls.contains('gw-cred-val') || cls.contains('gw-pw-code')) {
        return { mode: 'text', replacement: '••••••' };
      }
      if (tag === 'IMG' && el.closest && el.closest('.gw-qr-box')) {
        return { mode: 'blur' };
      }

      // Network Hub: LAN client device hostnames & offline device rows
      if (cls.contains('rank-name') && el.closest && el.closest('.client-row')) {
        return { mode: 'text', replacement: 'Device ••••' };
      }

      // Network Hub: Tailscale peer name span (inside .ts-peer-name, skip the status .dot span)
      if (tag === 'SPAN' && !cls.contains('dot') && el.parentElement && el.parentElement.classList && el.parentElement.classList.contains('ts-peer-name')) {
        return { mode: 'text', replacement: 'Peer ••••' };
      }

      // Network Hub: Pi-hole live blocked feed client segment (keep server + time)
      if (cls.contains('feed-meta')) {
        return { mode: 'feed-meta' };
      }

      // Weather Widget: location badge (e.g. "📍 Local City, ST")
      if (cls.contains('weather-loc-badge')) {
        return { mode: 'text', replacement: '📍 Local Area' };
      }

      // School Hub: route checkpoint stop labels & live street metric
      if (cls.contains('rsn-lbl')) {
        return { mode: 'text', replacement: 'Stop' };
      }
      if (cls.contains('bm-val') && String(el.textContent || '').trim().startsWith('🛣️')) {
        return { mode: 'text', replacement: '🛣️ ••••••' };
      }
    }

    return null;
  }

  // === HubPrivacyController (Non-Destructive DOM Redactor) ===

  /**
   * Stateful DOM & Shadow DOM privacy redactor backed by WeakMap raw-value snapshots,
   * per-root MutationObservers, and a re-entrancy guard (`_isMutating`) for instant clean restoration.
   */
  class HubPrivacyController {
    constructor() {
      this._enabled = readStoredEnabled();
      this._subscribers = new Set();
      this._textSnapshots = new WeakMap();        // Text -> { raw, masked }
      this._attrSnapshots = new WeakMap();        // Element -> Map<attrName, { raw, masked }>
      this._observedRoots = new WeakSet();        // Node/ShadowRoot already observed
      this._observers = new Set();                // Active MutationObserver instances
      this._rafId = 0;
      this._sweepTimer = null;
      this._nameCacheSig = '';
      this._nameRegexes = { fullRe: null, tokenStandaloneRe: null, tokenCompoundRe: null, tokenSnakeRe: null };
      this._isMutating = false;
    }

    isEnabled() {
      return Boolean(this._enabled);
    }

    _refreshNameRules(hassOverride = null) {
      const info = collectSensitiveNames(hassOverride);
      const sig = `${info.fullNames.join(',')}|${info.tokens.join(',')}`;
      if (sig !== this._nameCacheSig) {
        this._nameCacheSig = sig;
        this._nameRegexes = buildNameRegexes(info);
      }
      return this._nameRegexes;
    }

    redactText(text, hassOverride = null) {
      const rules = this._refreshNameRules(hassOverride);
      return redactStringWithRules(text, rules);
    }

    subscribe(listener, { immediate = false } = {}) {
      if (typeof listener !== 'function') return () => {};
      this._subscribers.add(listener);
      if (immediate) {
        try { listener(this._enabled); } catch (_) {}
      }
      return () => {
        this._subscribers.delete(listener);
      };
    }

    _notify() {
      if (document.documentElement) {
        if (this._enabled) {
          document.documentElement.setAttribute('data-hub-privacy', '1');
        } else {
          document.documentElement.removeAttribute('data-hub-privacy');
        }
      }
      for (const fn of this._subscribers) {
        try { fn(this._enabled); } catch (_) {}
      }
      try {
        window.dispatchEvent(new CustomEvent('hub-privacy-change', { detail: { enabled: this._enabled } }));
      } catch (_) {}
    }

    setEnabled(nextVal, { persist = true, silent = false } = {}) {
      const next = Boolean(nextVal);
      if (persist) writeStoredEnabled(next);
      const changed = next !== this._enabled;
      this._enabled = next;

      if (next) {
        this._startActiveLoop();
        this.applyNow();
      } else {
        this._stopActiveLoop();
        this.restoreAll();
      }

      if (changed || !silent) {
        this._notify();
      }
      return this._enabled;
    }

    toggle() {
      return this.setEnabled(!this._enabled);
    }

    _ensureBlurStyle(rootNode) {
      if (!rootNode) return;
      const isDoc = rootNode === document;
      const host = isDoc ? (document.head || document.documentElement) : rootNode;
      if (!host) return;
      const existing = isDoc
        ? document.getElementById(BLUR_STYLE_ID)
        : (typeof rootNode.getElementById === 'function' ? rootNode.getElementById(BLUR_STYLE_ID) : null);
      if (!existing) {
        const st = document.createElement('style');
        st.id = BLUR_STYLE_ID;
        st.textContent = BLUR_CSS;
        host.appendChild(st);
      }
    }

    _observeRoot(rootNode) {
      if (!this._enabled || !rootNode || typeof MutationObserver === 'undefined') return;
      if (this._observedRoots.has(rootNode)) return;
      try {
        const obs = new MutationObserver(() => {
          if (this._isMutating || !this._enabled) return;
          this._scheduleSweep();
        });
        obs.observe(rootNode, {
          childList: true,
          subtree: true,
          characterData: true,
        });
        this._observedRoots.add(rootNode);
        this._observers.add(obs);
      } catch (_) {}
    }

    _scheduleSweep() {
      if (!this._enabled || this._rafId) return;
      const sched = typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame.bind(window)
        : (cb) => setTimeout(cb, 16);
      this._rafId = sched(() => {
        this._rafId = 0;
        if (this._enabled) this.applyNow();
      });
    }

    _startActiveLoop() {
      if (this._sweepTimer) return;
      this._sweepTimer = setInterval(() => {
        if (this._enabled) this.applyNow();
      }, 500);
    }

    _stopActiveLoop() {
      if (this._sweepTimer) {
        clearInterval(this._sweepTimer);
        this._sweepTimer = null;
      }
      if (this._rafId) {
        if (typeof window.cancelAnimationFrame === 'function') {
          try { window.cancelAnimationFrame(this._rafId); } catch (_) {}
        }
        this._rafId = 0;
      }
      for (const obs of this._observers) {
        try { obs.disconnect(); } catch (_) {}
      }
      this._observers.clear();
      this._observedRoots = new WeakSet();
    }

    /** Mask a Text node while storing its original raw text in `_textSnapshots` for lossless restoration. */
    _maskTextNode(textNode, maskedValue) {
      const cur = textNode.nodeValue || '';
      const prev = this._textSnapshots.get(textNode);
      if (prev && cur === prev.masked) {
        if (maskedValue !== prev.masked) {
          textNode.nodeValue = maskedValue;
          prev.masked = maskedValue;
        }
        return;
      }
      if (maskedValue !== cur) {
        this._textSnapshots.set(textNode, { raw: cur, masked: maskedValue });
        textNode.nodeValue = maskedValue;
      }
    }

    _restoreTextNode(textNode) {
      const prev = this._textSnapshots.get(textNode);
      if (!prev) return;
      if (textNode.nodeValue === prev.masked) {
        textNode.nodeValue = prev.raw;
      }
      this._textSnapshots.delete(textNode);
    }

    _maskAttr(el, attrName, maskedValue) {
      const cur = el.getAttribute(attrName);
      if (cur == null || cur === '') return;
      let map = this._attrSnapshots.get(el);
      const prev = map ? map.get(attrName) : null;
      if (prev && cur === prev.masked) return;
      if (maskedValue !== cur) {
        if (!map) {
          map = new Map();
          this._attrSnapshots.set(el, map);
        }
        map.set(attrName, { raw: cur, masked: maskedValue });
        el.setAttribute(attrName, maskedValue);
      }
    }

    _restoreAttrs(el) {
      const map = this._attrSnapshots.get(el);
      if (map) {
        for (const [attrName, entry] of map.entries()) {
          if (el.getAttribute(attrName) === entry.masked) {
            el.setAttribute(attrName, entry.raw);
          }
        }
        this._attrSnapshots.delete(el);
      }
      if (el.getAttribute && el.getAttribute('data-hub-privacy-blur') === '1') {
        el.removeAttribute('data-hub-privacy-blur');
      }
    }

    /** Walk a document or ShadowRoot tree (depth <= 20), attaching observers and masking text, titles, and inputs. */
    _processTree(rootNode, rules, depth = 0) {
      if (!rootNode || depth > 20) return;

      const isRootShadow = rootNode instanceof ShadowRoot;
      if (rootNode === document || isRootShadow) {
        this._observeRoot(rootNode === document ? (document.body || document.documentElement) : rootNode);
      }

      const startNode = rootNode === document ? (document.body || document.documentElement) : rootNode;
      if (!startNode) return;

      let hadBlurInRoot = false;

      const walk = (node, semanticOverride) => {
        if (!node) return;
        const nt = node.nodeType;

        if (nt === 3) {
          // Text node
          const parent = node.parentElement;
          if (parent && (SKIP_TEXT_PARENTS.has(parent.tagName) || parent.isContentEditable)) {
            return;
          }
          const rawVal = node.nodeValue || '';
          if (!rawVal.trim()) return;

          const prev = this._textSnapshots.get(node);
          const effectiveRaw = (prev && rawVal === prev.masked) ? prev.raw : rawVal;

          let masked = effectiveRaw;
          if (semanticOverride) {
            if (semanticOverride.mode === 'text') {
              // Preserve leading/trailing whitespace & emoji prefixes cleanly
              const lead = effectiveRaw.slice(0, effectiveRaw.length - effectiveRaw.trimStart().length);
              const trail = effectiveRaw.slice(effectiveRaw.trimEnd().length);
              masked = `${lead}${semanticOverride.replacement}${trail}`;
            } else if (semanticOverride.mode === 'feed-meta') {
              // Format: "<client_or_ip> · <server> · <time>" -> mask first segment + redact rest
              const parts = effectiveRaw.split(' · ');
              if (parts.length >= 2) {
                parts[0] = 'Device ••••';
                masked = redactStringWithRules(parts.join(' · '), rules);
              } else {
                masked = redactStringWithRules(effectiveRaw, rules);
              }
            }
          } else {
            masked = redactStringWithRules(effectiveRaw, rules);
          }

          this._maskTextNode(node, masked);
          return;
        }

        if (nt !== 1 && nt !== 11) return;

        // Element node
        if (nt === 1) {
          const tag = node.tagName || '';
          if (SKIP_TEXT_PARENTS.has(tag)) return;

          // Never redact the privacy toggle's own static label container
          if (node.getAttribute && node.getAttribute('data-privacy-exempt') === '1') {
            return;
          }

          // Check semantic mask on this element
          const sem = resolveSemanticMask(node);
          if (sem && sem.mode === 'blur') {
            if (node.getAttribute('data-hub-privacy-blur') !== '1') {
              node.setAttribute('data-hub-privacy-blur', '1');
            }
            hadBlurInRoot = true;
            // Still recurse into shadowRoot if needed? No, blur covers visual box cleanly
            if (tag === 'IMG' || (node.classList && node.classList.contains('adm-avatar'))) return;
          }

          // Mask tooltip `title` attribute reversibly
          if (node.hasAttribute && node.hasAttribute('title')) {
            const rawTitle = node.getAttribute('title') || '';
            const attrMap = this._attrSnapshots.get(node);
            const prevTitle = attrMap && attrMap.get('title');
            const baseTitle = (prevTitle && rawTitle === prevTitle.masked) ? prevTitle.raw : rawTitle;
            const nextTitle = sem && sem.mode === 'text'
              ? sem.replacement
              : redactStringWithRules(baseTitle, rules);
            if (nextTitle !== baseTitle) {
              this._maskAttr(node, 'title', nextTitle);
            }
          }

          // Protect <input> / <textarea>: blur sensitive .value visually (NEVER mutate .value!)
          if (tag === 'INPUT' || tag === 'TEXTAREA') {
            if (node.hasAttribute && node.hasAttribute('placeholder')) {
              const rawPh = node.getAttribute('placeholder') || '';
              const attrMap = this._attrSnapshots.get(node);
              const prevPh = attrMap && attrMap.get('placeholder');
              const basePh = (prevPh && rawPh === prevPh.masked) ? prevPh.raw : rawPh;
              const nextPh = redactStringWithRules(basePh, rules);
              if (nextPh !== basePh) this._maskAttr(node, 'placeholder', nextPh);
            }
            const inputType = String(node.type || 'text').toLowerCase();
            if (inputType !== 'hidden' && inputType !== 'checkbox' && inputType !== 'radio' && inputType !== 'range' && inputType !== 'color' && inputType !== 'number') {
              const val = String(node.value || '');
              if (val && redactStringWithRules(val, rules) !== val) {
                if (node.getAttribute('data-hub-privacy-blur') !== '1') {
                  node.setAttribute('data-hub-privacy-blur', '1');
                }
                hadBlurInRoot = true;
              }
            }
            return;
          }

          // Recurse into Shadow DOM if present
          if (node.shadowRoot) {
            this._processTree(node.shadowRoot, rules, depth + 1);
          }

          const nextSem = (sem && sem.mode !== 'blur') ? sem : semanticOverride;
          for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
            walk(ch, nextSem);
          }
          return;
        }

        // DocumentFragment / ShadowRoot
        for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
          walk(ch, semanticOverride);
        }
      };

      walk(startNode, null);

      if (hadBlurInRoot) {
        this._ensureBlurStyle(isRootShadow ? rootNode : document);
      }
    }

    _restoreTree(rootNode, depth = 0) {
      if (!rootNode || depth > 20) return;
      const startNode = rootNode === document ? (document.body || document.documentElement) : rootNode;
      if (!startNode) return;

      const walk = (node) => {
        if (!node) return;
        const nt = node.nodeType;
        if (nt === 3) {
          this._restoreTextNode(node);
          return;
        }
        if (nt === 1) {
          this._restoreAttrs(node);
          if (node.shadowRoot) {
            this._restoreTree(node.shadowRoot, depth + 1);
          }
        }
        for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
          walk(ch);
        }
      };

      walk(startNode);
    }

    applyNow(hassOverride = null) {
      if (!this._enabled || this._isMutating) return;
      this._isMutating = true;
      try {
        const rules = this._refreshNameRules(hassOverride);
        this._processTree(document, rules, 0);
      } catch (_) {
        // Ignore transient DOM frame errors
      } finally {
        this._isMutating = false;
      }
    }

    restoreAll() {
      this._isMutating = true;
      try {
        this._restoreTree(document, 0);
      } catch (_) {
      } finally {
        this._isMutating = false;
      }
    }
  }

  // === Cross-Tab Sync, Lifecycle & Global API ===

  const controller = new HubPrivacyController();

  const onRouteChange = () => {
    if (controller.isEnabled()) {
      controller._scheduleSweep();
      setTimeout(() => { if (controller.isEnabled()) controller.applyNow(); }, 180);
    }
  };

  const onStorageSync = (e) => {
    if (!e || e.key !== STORAGE_KEY) return;
    const next = e.newValue === '1';
    if (next !== controller.isEnabled()) {
      controller.setEnabled(next, { persist: false });
    }
  };

  window.addEventListener('location-changed', onRouteChange);
  window.addEventListener('popstate', onRouteChange);
  window.addEventListener('storage', onStorageSync);

  window.__hubPrivacyCleanup = () => {
    controller._stopActiveLoop();
    window.removeEventListener('location-changed', onRouteChange);
    window.removeEventListener('popstate', onRouteChange);
    window.removeEventListener('storage', onStorageSync);
  };

  window.HubPrivacy = Object.freeze({
    VERSION: HUB_PRIVACY_VER,
    STORAGE_KEY,
    isEnabled: () => controller.isEnabled(),
    setEnabled: (val) => controller.setEnabled(val),
    toggle: () => controller.toggle(),
    subscribe: (fn, opts) => controller.subscribe(fn, opts),
    redactText: (text, hassOverride) => controller.redactText(text, hassOverride),
    collectSensitiveNames: (hassOverride) => collectSensitiveNames(hassOverride),
    applyNow: (hassOverride) => controller.applyNow(hassOverride),
    restoreAll: () => controller.restoreAll(),
  });

  function boot() {
    if (controller.isEnabled()) {
      controller.setEnabled(true, { persist: false, silent: true });
      if (document.documentElement) {
        document.documentElement.setAttribute('data-hub-privacy', '1');
      }
    }
  }

  if (document.readyState === 'loading' || !document.body) {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
