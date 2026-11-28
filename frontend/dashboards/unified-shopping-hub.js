/**
 * Unified Shopping Hub Dashboard (custom:unified-shopping-hub) — v28
 * Home Hub — Dual-Mode Family Shopping List, Interactive Product Catalog Modal (Grid/List, Faceted Filters,
 * Bulk Multi-Select, Live Qty Steppers & Product DB Editor),
 * Dietary Claims/Ingredients/Open Food Facts Enrichment, Multi-Store 1-Click Sync Bookmarklet (7 Stores),
 * Live Price-Change Diff Preview, Multi-Page Walmart Importer, Seamless UPC Lookup & Permanent History Purge,
 * Categorized Searchable Weekly Staples Shelf, 1-Tap Whole-Number Quantity Steppers,
 * 1-Tap Remove & Touch Swipe-Left-to-Delete, Select All to Cart, Reusable Starter Baskets & Completed Trip History
 *
 * Features:
 *   - Auto-detects Kid Mode via HubAccess.isShoppingKidMode(hass) -> playful Kids Requests Mode
 *   - Adult Mode: Executive KPIs (dynamically filtered by store), Kids Requests Approval Banner,
 *     Quick-Add with qty stepper + inline qty ("Milk", "2x Eggs", "078742100456") & history/UPC autocomplete,
 *     Store Filter Strip, Dietary Claim & Search Filter Bar, Categorized Searchable Weekly Staples Shelf,
 *     Select All to Cart & Quick Save Basket action strip, Auto-Aisle Grouped List with product thumbs,
 *     1-tap −/+ whole-number qty steppers, 1-tap ✕ remove & touch swipe-left-to-delete, dietary claim badges & Best Price comparison,
 *     Upgraded Collapsible In-Cart Tray w/ Complete Trip History flow, Uncheck All & Save Basket,
 *     and <hub-modal> workflows:
 *       1) shop-scan: Camera/Photo/Barcode/Receipt AI scanner via home_hub.shopping_scan + manual UPC lookup
 *       2) shop-settings: 2-Tab Settings (Stores & Options | Multi-Store Sync Bookmarklet + Price-Change Diff Preview)
 *       3) shop-edit: Full item editor w/ qty stepper, multi-store selector, exact per-store prices, price_lookup,
 *          Remove vs 2-step Delete Forever purge, and Claims, Department, Ingredients, Allergens & Open Food Facts enrichment
 *       4) shop-walmart-cart: 1-Tap Send to Walmart Cart modal
 *       5) shop-baskets: 2-Tab Starter Baskets & Completed Trip History modal
 *       6) shop-catalog: Wide interactive Product Catalog modal (sticky facet sidebar for Quick Views, Aisles, Stores, Brands & Claims,
 *          Grid/List toggle, 6 sort pills, Bulk Multi-Select -> Add/Star, inline live qty steppers)
 *       7) shop-catalog-detail: Catalog Product Inspector & Database Editor (update_history, OFF enrich, 2-step catalog purge)
 */

// ============================================================================
// CONSTANTS, DIETARY CLAIM RULES, DEFAULT AISLES/STORES & SYNC ORIGINS
// ============================================================================
const SHOPPING_HUB_VER = 29;

// Canonical dietary & nutrition claim vocabulary shared across filters, badges, and submodules
const CANONICAL_NUTRIENT_CLAIMS = [
  'Gluten-Free',
  'Organic',
  'No Salt Added',
  'Low Sodium',
  'Sugar-Free',
  'No Sugar Added',
  'Dairy-Free',
  'Lactose-Free',
  'Nut-Free',
  'Peanut-Free',
  'Soy-Free',
  'Non-GMO',
  'High Protein',
  'Whole Grain',
  'Keto',
  'Vegan',
  'Vegetarian',
  'Kosher',
  'Fat-Free',
  'Low Fat',
  'Reduced Fat',
  'No Artificial Flavors',
  'No Artificial Colors/Dyes',
  'No Preservatives',
  'No High Fructose Corn Syrup',
  'Cage-Free',
  'Pasture-Raised',
  'Grass-Fed',
  'Wild-Caught',
];

const CLAIM_PRESET_CHIPS = [
  'Gluten-Free',
  'Organic',
  'Dairy-Free',
  'No Salt Added',
  'Low Sodium',
  'No Sugar Added',
  'Sugar-Free',
  'Nut-Free',
  'Soy-Free',
  'Non-GMO',
  'High Protein',
  'Whole Grain',
  'Vegan',
  'Vegetarian',
  'Kosher',
  'Keto',
  'No Preservatives',
  'No High Fructose Corn Syrup',
];

// Fallback regex rules to infer canonical dietary claims from staple titles/departments when explicit tags are absent
const STAPLE_CLAIM_RULES = [
  ['Gluten-Free', /\b(?:gluten[- ]?free|no gluten|free from gluten)\b/i],
  ['Organic', /\b(?:usda\s+organic|organic|organically grown)\b/i],
  ['No Salt Added', /\b(?:no salt added|unsalted|without added salt|salt[- ]?free|zero salt)\b/i],
  ['Low Sodium', /\b(?:low[- ]?sodium|reduced[- ]?sodium|less sodium|lightly salted|low[- ]?salt|reduced[- ]?salt)\b/i],
  ['No Sugar Added', /\b(?:no sugar added|no added sugar|unsweetened|without added sugar)\b/i],
  ['Sugar-Free', /\b(?:sugar[- ]?free|zero sugar|0g?\s*sugar|no sugar(?!\s+added))\b/i],
  ['Dairy-Free', /\b(?:dairy[- ]?free|non[- ]?dairy|no dairy|milk[- ]?free)\b/i],
  ['Lactose-Free', /\b(?:lactose[- ]?free|no lactose)\b/i],
  ['Nut-Free', /\b(?:tree[- ]?nut[- ]?free|nut[- ]?free|no nuts)\b/i],
  ['Peanut-Free', /\b(?:peanut[- ]?free|no peanuts?)\b/i],
  ['Soy-Free', /\b(?:soy[- ]?free|no soy)\b/i],
  ['Non-GMO', /\b(?:non[- ]?gmo|gmo[- ]?free|no gmo|no bioengineered)\b/i],
  ['High Protein', /\b(?:high[- ]?protein|protein[- ]?packed|extra protein|good source of protein|excellent source of protein)\b/i],
  ['Whole Grain', /\b(?:100%\s*whole\s+grain|whole[- ]?grains?|whole[- ]?wheat)\b/i],
  ['Keto', /\b(?:keto(?:[- ]?friendly|genic)?)\b/i],
  ['Vegan', /\b(?:vegan|plant[- ]?based)\b/i],
  ['Vegetarian', /\b(?:vegetarian)\b/i],
  ['Kosher', /\b(?:kosher)\b/i],
  ['Fat-Free', /\b(?:fat[- ]?free|0%\s*(?:milk)?fat|non[- ]?fat|zero fat|skim)\b/i],
  ['Low Fat', /\b(?:low[- ]?fat|1%\s*(?:low[- ]?fat|milkfat|milk))\b/i],
  ['Reduced Fat', /\b(?:reduced[- ]?fat|2%\s*(?:reduced[- ]?fat|milkfat|milk)|less fat)\b/i],
  ['No Artificial Flavors', /\b(?:no artificial flavou?rs?|without artificial flavou?rs?|no artificial colors or flavou?rs?)\b/i],
  ['No Artificial Colors/Dyes', /\b(?:no artificial colou?rs?|no artificial dyes?|no synthetic colou?rs?|no synthetic dyes?|dye[- ]?free|no artificial colou?rs? or flavou?rs?|no fd&c)\b/i],
  ['No Preservatives', /\b(?:no preservatives?|no artificial preservatives?|preservative[- ]?free|without preservatives?)\b/i],
  ['No High Fructose Corn Syrup', /\b(?:no high[- ]?fructose corn syrup|no hfcs|hfcs[- ]?free|without high[- ]?fructose corn syrup)\b/i],
  ['Cage-Free', /\b(?:cage[- ]?free)\b/i],
  ['Pasture-Raised', /\b(?:pasture[- ]?raised)\b/i],
  ['Grass-Fed', /\b(?:grass[- ]?fed)\b/i],
  ['Wild-Caught', /\b(?:wild[- ]?caught)\b/i],
];
const CANONICAL_CLAIM_LOOKUP = new Map(CANONICAL_NUTRIENT_CLAIMS.map((c) => [c.toLowerCase(), c]));

// Default aisle taxonomy and built-in store definitions used until backend settings hydrate
const DEFAULT_AISLES = [
  { id: 'produce', name: 'Produce', emoji: '🥬' },
  { id: 'dairy', name: 'Dairy & Eggs', emoji: '🥛' },
  { id: 'meat', name: 'Meat & Deli', emoji: '🥩' },
  { id: 'bakery', name: 'Bakery', emoji: '🍞' },
  { id: 'frozen', name: 'Frozen', emoji: '🧊' },
  { id: 'pantry', name: 'Pantry', emoji: '🥫' },
  { id: 'drinks', name: 'Drinks', emoji: '🧃' },
  { id: 'snacks', name: 'Snacks & Kids', emoji: '🥨' },
  { id: 'household', name: 'Household', emoji: '🧻' },
  { id: 'personal', name: 'Personal Care', emoji: '🧴' },
  { id: 'other', name: 'Hardware & Other', emoji: '🔧' },
];

const DEFAULT_STORES = [
  { id: 'market32', name: 'Market 32 / Price Chopper', short: 'Market 32', color: '#ef4444' },
  { id: 'hannaford', name: 'Hannaford', short: 'Hannaford', color: '#dc2626' },
  { id: 'aldi', name: 'Aldi', short: 'Aldi', color: '#2563eb' },
  { id: 'target', name: 'Target', short: 'Target', color: '#f43f5e' },
  { id: 'walmart', name: 'Walmart', short: 'Walmart', color: '#0ea5e9' },
  { id: 'bjs', name: "BJ's Wholesale", short: "BJ's", color: '#e11d48' },
  { id: 'costco', name: 'Costco', short: 'Costco', color: '#1d4ed8' },
];

const BUILTIN_STORE_IDS = new Set(DEFAULT_STORES.map((s) => s.id));

// Whitelisted retailer origins accepted by the bookmarklet postMessage bridge (HubApi overrides when available)
const FALLBACK_ALLOWED_SYNC_ORIGINS = {
  'https://www.walmart.com': 'walmart',
  'https://shop.pricechopper.com': 'market32',
  'https://www.pricechopper.com': 'market32',
  'https://www.hannaford.com': 'hannaford',
  'https://www.target.com': 'target',
  'https://www.bjs.com': 'bjs',
  'https://www.costco.com': 'costco',
  'https://www.aldi.us': 'aldi',
  'https://shop.aldi.us': 'aldi',
  'https://www.instacart.com': 'instacart',
};

const FALLBACK_SYNC_STORE_PORTALS = [
  { id: 'walmart', label: 'Walmart Orders ↗', url: 'https://www.walmart.com/orders', color: '#0ea5e9' },
  { id: 'market32', label: 'Market 32 ↗', url: 'https://shop.pricechopper.com', color: '#ef4444' },
  { id: 'hannaford', label: 'Hannaford ↗', url: 'https://www.hannaford.com', color: '#dc2626' },
  { id: 'target', label: 'Target Purchases ↗', url: 'https://www.target.com/orders', color: '#f43f5e' },
  { id: 'bjs', label: "BJ's Orders ↗", url: 'https://www.bjs.com/myAccount/orderHistory', color: '#e11d48' },
  { id: 'costco', label: 'Costco Orders ↗', url: 'https://www.costco.com/OrderStatusCmd', color: '#1d4ed8' },
  { id: 'aldi', label: 'Aldi Online ↗', url: 'https://shop.aldi.us', color: '#2563eb' },
];

// Fallback category tabs and quick-pick chips for Kids Requests mode before server picks load
const KID_QUICK_CATEGORIES_FALLBACK = [
  { id: 'snacks', label: 'Snacks & Lunch', emoji: '🥨' },
  { id: 'fruit', label: 'Fruit & Veggies', emoji: '🍓' },
  { id: 'treats', label: 'Frozen & Treats', emoji: '🍨' },
  { id: 'breakfast', label: 'Breakfast & Yogurt', emoji: '🥞' },
  { id: 'drinks', label: 'Drinks', emoji: '🧃' },
];

const KID_QUICK_CHIPS = [
  { emoji: '🍓', label: 'Strawberries', name: 'Strawberries', category: 'fruit', brand: '', image_url: '' },
  { emoji: '🧀', label: 'Goldfish Crackers', name: 'Goldfish Crackers', category: 'snacks', brand: 'Pepperidge Farm', image_url: '' },
  { emoji: '🍬', label: 'Fruit Snacks', name: 'Fruit Snacks', category: 'snacks', brand: '', image_url: '' },
  { emoji: '🧀', label: 'Mac & Cheese', name: 'Mac & Cheese', category: 'snacks', brand: '', image_url: '' },
  { emoji: '🧃', label: 'Juice Boxes', name: 'Juice Boxes', category: 'drinks', brand: '', image_url: '' },
  { emoji: '🍦', label: 'Greek Yogurt', name: 'Greek Yogurt', category: 'breakfast', brand: '', image_url: '' },
  { emoji: '🍌', label: 'Bananas', name: 'Bananas', category: 'fruit', brand: '', image_url: '' },
  { emoji: '🍪', label: 'Cookies', name: 'Cookies', category: 'snacks', brand: '', image_url: '' },
];

const RESTRICTED_ID_TO_NAME = {};

// All <hub-modal> portal IDs owned by this dashboard so disconnectedCallback can close them cleanly
const SHOP_PORTAL_IDS = ['hub-shop-scan', 'shop-scan', 'shop-settings', 'shop-edit', 'shop-walmart-cart', 'shop-baskets', 'shop-catalog', 'shop-catalog-detail'];

const BASKET_EMOJIS = ['🧺', '🛒', '🌮', '🥪', '🍳', '🎉', '🏠', '🏕️', '🍕', '🥗'];

// Shared frozen constants consumed by lazy-loaded shopping/ modal submodules
window.HubShoppingConst = Object.freeze({
  CANONICAL_NUTRIENT_CLAIMS,
  CLAIM_PRESET_CHIPS,
  BUILTIN_STORE_IDS,
  BASKET_EMOJIS,
});

// ============================================================================
// LAZY SUBMODULE LOADER & PROTOTYPE MIXIN BRIDGE
// ============================================================================

// Modal workflows & bookmarklet extractors live in dashboards/shopping/ and attach via window.HubShoppingMixins
const SHOP_SUBMODULES = [
  ['hub-shop-extractors-v1', '/local/hub/dashboards/shopping/shop-extractors.js?v=1'],
  ['hub-shop-edit-v1', '/local/hub/dashboards/shopping/shop-edit.js?v=1'],
  ['hub-shop-baskets-sync-v1', '/local/hub/dashboards/shopping/shop-baskets-sync.js?v=1'],
  ['hub-shop-catalog-v1', '/local/hub/dashboards/shopping/shop-catalog.js?v=1'],
];

let _shopModulesPromise = null;

// Copy loaded submodule descriptor maps onto UnifiedShoppingHub.prototype, replacing lazy proxy stubs
function _applyLoadedShoppingMixins(TargetCtor) {
  const Ctor = TargetCtor || customElements.get('unified-shopping-hub');
  const mixins = window.HubShoppingMixins;
  if (!Ctor || !Ctor.prototype || !mixins) return;
  for (const key of ['edit', 'basketsSync', 'catalog']) {
    if (mixins[key]) {
      try { Object.defineProperties(Ctor.prototype, mixins[key]); } catch (_) {}
    }
  }
}

// Single-flight script loader for shopping submodules; clears cached promise on failure so subsequent opens retry
function _loadShoppingSubmodules() {
  if (!_shopModulesPromise) {
    _shopModulesPromise = Promise.all(
      SHOP_SUBMODULES.map(([id, src]) => window.HubCore.loadScriptOnce(id, src))
    ).then(() => {
      _applyLoadedShoppingMixins();
    }).catch((err) => {
      _shopModulesPromise = null;
      throw err;
    });
  }
  return _shopModulesPromise;
}

// ============================================================================
// MAIN CUSTOM ELEMENT, STATE & ACCESS GUARDS
// ============================================================================

class UnifiedShoppingHub extends (window.HubCardBase || HTMLElement) {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._hass = null;
    this._config = {};
    this._shoppingHubVersion = SHOPPING_HUB_VER;
    this._initialized = false;
    this._modeKey = '';
    this._layout = 'desktop';
    this._layoutUnbind = null;
    this._pollTimer = null;
    this._autoPriceTimer = null;

    // List data, store/dietary filters, quick-add qty, and optimistic debounce trackers
    this._data = null;
    this._loading = false;
    this._error = '';
    this._selectedStore = 'all'; // 'all' | 'any' | <storeId>
    this._quickAddUseFilterStore = true;
    this._quickAddQty = 1;
    this._qtySaveTimers = new Map();
    this._pendingDeletes = new Set();
    this._claimFilter = '';
    this._searchQuery = '';
    this._acOpen = false;
    this._acQuery = '';

    // Collapsible UI section state and Kid Mode quick-pick filter state
    this._collapsedAisles = {};
    this._staplesCollapsed = false;
    this._staplesSearch = '';
    this._staplesAisle = 'all';
    this._staplesClaim = '';
    this._staplesTrimMode = false;
    this._staplesExpandedAll = false;
    this._cartCollapsed = true;
    this._kidQuickCat = 'all';
    this._kidQuickQuery = '';
    this._kidQuickShowAll = false;

    // Restore per-tab store selection and collapsible panel states across reloads
    try {
      const savedStore = window.sessionStorage.getItem('hub_shop_store');
      if (savedStore) this._selectedStore = savedStore;
      if (window.sessionStorage.getItem('hub_shop_staples_col') === '1') this._staplesCollapsed = true;
      if (window.sessionStorage.getItem('hub_shop_cart_open') === '1') this._cartCollapsed = false;
      const savedAisles = window.sessionStorage.getItem('hub_shop_aisles_col');
      if (savedAisles) {
        const parsed = JSON.parse(savedAisles);
        if (parsed && typeof parsed === 'object') this._collapsedAisles = parsed;
      }
    } catch (_) {}

    // Interactive Product Catalog modal state (persisted across modal open/close)
    this._catalogOpen = false;
    let savedCatView = 'grid';
    try {
      const sv = window.sessionStorage.getItem('hub_shop_cat_view');
      if (sv === 'list' || sv === 'grid') savedCatView = sv;
    } catch (_) {}
    this._catalogState = {
      loaded: false,
      loading: false,
      error: '',
      items: [],
      total: 0,
      q: '',
      quick: 'all', // 'all' | 'staples' | 'not_on_list' | 'on_list' | 'priced' | 'multi_store' | 'has_claims'
      aisle: 'all',
      store: 'all',
      brand: '',
      claim: '',
      sort: 'popular', // 'popular' | 'recent' | 'name' | 'price_asc' | 'price_desc' | 'stores'
      viewMode: savedCatView,
      selectMode: false,
      selectedKeys: new Set(),
      mobileFiltersOpen: false,
      applyStoreOverride: true,
      limit: 60,
      busyKeys: new Set(),
      bulkBusy: false,
    };

    // Modal & inline prompt draft states
    this._editDraft = null;
    this._scanDraft = null;
    this._settingsDraft = null;
    this._walmartCartDraft = null;
    this._basketsDraft = null;
    this._catDetailDraft = null;
    this._tripCompletePrompt = null;
    this._boundOnWindowMessage = (e) => this._onWindowMessage(e);
    this._wmSyncInitSent = false;
    this._edPurgeTimer = null;
    this._catPurgeTimer = null;
  }

  setConfig(config) {
    this._config = config || {};
  }

  getCardSize() {
    return 12;
  }

  _esc(str) {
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

  _toast(msg, tone = 'info', duration = 3000) {
    if (window.HubCore && typeof window.HubCore.toast === 'function') {
      window.HubCore.toast(msg, { tone, duration });
    }
  }

  // Determine whether the active HA user should see Kids Requests mode via centralized HubAccess policy
  _isRestricted() {
    if (window.HubAccess && typeof window.HubAccess.isShoppingKidMode === 'function') {
      return Boolean(window.HubAccess.isShoppingKidMode(this._hass));
    }
    if (window.HubAccess && typeof window.HubAccess.isRestricted === 'function') {
      return Boolean(window.HubAccess.isRestricted(this._hass));
    }
    const u = this._hass && this._hass.user;
    if (!u || u.is_owner || u.is_admin) return false;
    return false;
  }

  // Extract capitalized first name of the signed-in HA user for item attribution and kid request matching
  _currentUserName() {
    const u = this._hass && this._hass.user;
    if (!u) return 'Family';
    const uid = String(u.id || '').trim();
    if (RESTRICTED_ID_TO_NAME[uid]) return RESTRICTED_ID_TO_NAME[uid];
    const raw = String(u.name || '').trim();
    if (!raw) return 'Family';
    const first = raw.split(/\s+/)[0];
    return first ? first.charAt(0).toUpperCase() + first.slice(1) : 'Family';
  }

  // Install pull-to-refresh guard while exempting horizontally scrollable store/claim/catalog strips
  _installPtrGuard() {
    if (window.HubCore && typeof window.HubCore.installPtrGuard === 'function') {
      window.HubCore.installPtrGuard(this, {
        ignoreSelector: '.shop-store-strip, .shop-ac-list, .shop-staples-scroll, .dietary-claims-strip, .staples-filter-strip, .staples-aisle-strip, .staples-scroll-box, .cat-sort-strip, .cat-hstrip',
      });
      return;
    }
    let node = this;
    while (node) {
      if (node.style && node !== document.documentElement) {
        node.style.removeProperty('overscroll-behavior-y');
        node.style.removeProperty('overscroll-behavior');
      }
      if (node.parentNode) node = node.parentNode;
      else if (node.host) node = node.host;
      else break;
    }
  }

  // ============================================================================
  // MULTI-STORE BOOKMARKLET & POSTMESSAGE SYNC BRIDGE
  // ============================================================================

  // Idempotently register the cross-origin window message listener for retailer sync bookmarklets
  _ensureWmMessageListener() {
    if (!this._boundOnWindowMessage) {
      this._boundOnWindowMessage = (e) => this._onWindowMessage(e);
    }
    window.removeEventListener('message', this._boundOnWindowMessage);
    window.addEventListener('message', this._boundOnWindowMessage);
  }

  _getAllowedSyncOrigins() {
    return (window.HubApi && window.HubApi.ALLOWED_SYNC_ORIGINS) || FALLBACK_ALLOWED_SYNC_ORIGINS;
  }

  _getSyncStorePortals() {
    return (window.HubApi && Array.isArray(window.HubApi.STORE_PORTALS))
      ? window.HubApi.STORE_PORTALS
      : FALLBACK_SYNC_STORE_PORTALS;
  }

  _walmartProductUrl(usItemId) {
    const clean = String(usItemId == null ? '' : usItemId).trim();
    if (!clean) return '';
    if (window.HubApi && typeof window.HubApi.walmartProductUrl === 'function') {
      return window.HubApi.walmartProductUrl(clean);
    }
    return `https://www.walmart.com/ip/${encodeURIComponent(clean)}`;
  }

  _walmartSearchUrl(query) {
    if (window.HubApi && typeof window.HubApi.walmartSearchUrl === 'function') {
      return window.HubApi.walmartSearchUrl(query);
    }
    return `https://www.walmart.com/search?q=${encodeURIComponent(String(query == null ? '' : query))}`;
  }

  // Fetch known Walmart item IDs and top catalog items so the retailer bookmarklet can fetch live prices (falls back to legacy walmart_ids)
  async _fetchSyncCatalog() {
    try {
      let json = null;
      if (window.HubApi && typeof window.HubApi.get === 'function') {
        json = await window.HubApi.get('shopping_hub', { cmd: 'sync_catalog' });
      } else {
        const resp = await fetch(`/api/home_hub/status?action=shopping_hub&cmd=sync_catalog&_t=${Date.now()}`, {
          cache: 'no-store',
        });
        if (resp.ok) json = await resp.json();
      }
      if (json && json.ok !== false) {
        const ids = Array.isArray(json.walmart_ids)
          ? json.walmart_ids
          : (Array.isArray(json.us_item_ids) ? json.us_item_ids : []);
        const topItems = Array.isArray(json.top_items) ? json.top_items : [];
        return {
          walmart_ids: ids,
          walmart_count: Number(json.walmart_count != null ? json.walmart_count : (json.count != null ? json.count : ids.length)) || 0,
          top_items: topItems,
        };
      }
    } catch (_) {}
    try {
      let j2 = null;
      if (window.HubApi && typeof window.HubApi.get === 'function') {
        j2 = await window.HubApi.get('shopping_hub', { cmd: 'walmart_ids' });
      } else {
        const resp2 = await fetch(`/api/home_hub/status?action=shopping_hub&cmd=walmart_ids&_t=${Date.now()}`, {
          cache: 'no-store',
        });
        if (resp2.ok) j2 = await resp2.json();
      }
      if (j2 && j2.ok !== false) {
        const ids2 = Array.isArray(j2.us_item_ids) ? j2.us_item_ids : [];
        return {
          walmart_ids: ids2,
          walmart_count: Number(j2.count != null ? j2.count : ids2.length) || 0,
          top_items: [],
        };
      }
    } catch (_) {}
    return { walmart_ids: [], walmart_count: 0, top_items: [] };
  }

  // Map incoming bookmarklet origin and payload source field to a valid configured store ID
  _resolveSyncStoreId(origin, rawData) {
    const stores = this._getSettings().stores || [];
    const validIds = new Set(stores.map((s) => String(s.id || '').toLowerCase()).filter(Boolean));
    for (const id of BUILTIN_STORE_IDS) validIds.add(id);

    const srcRaw = (rawData && typeof rawData === 'object' && typeof rawData.source === 'string')
      ? rawData.source.trim().toLowerCase()
      : '';
    if (srcRaw && validIds.has(srcRaw)) return srcRaw;

    const mapped = this._getAllowedSyncOrigins()[origin] || '';
    if (mapped === 'instacart') return validIds.has('aldi') ? 'aldi' : 'market32';
    if (mapped && validIds.has(mapped)) return mapped;
    return 'walmart';
  }

  // When opened as a popup by the store bookmarklet (?wm_sync=1 or ?store_sync=1), proactively post hub_wm_ready back to window.opener
  async _maybeSendProactiveWmReady() {
    if (this._wmSyncInitSent) return;
    let isWmSync = false;
    try {
      const sp = new URLSearchParams(window.location.search || '');
      isWmSync = sp.get('wm_sync') === '1' || sp.get('store_sync') === '1';
    } catch (_) {}
    if (!isWmSync || !window.opener) return;
    let refOrigin = '';
    try {
      if (document.referrer) {
        const u = new URL(document.referrer);
        if (this._getAllowedSyncOrigins()[u.origin]) refOrigin = u.origin;
      }
    } catch (_) {}
    if (!refOrigin) return;
    this._wmSyncInitSent = true;
    const res = await this._fetchSyncCatalog();
    if (!this.isConnected || !window.opener) return;
    try {
      window.opener.postMessage({
        type: 'hub_wm_ready',
        us_item_ids: res.walmart_ids || [],
        count: res.walmart_count || 0,
        top_items: res.top_items || [],
      }, refOrigin);
    } catch (_) {}
  }

  // Handle cross-origin postMessage handshakes (hub_wm_hello) and extracted store payloads (hub_wm_payload) from whitelisted retailer tabs
  async _onWindowMessage(e) {
    if (!e || !this._getAllowedSyncOrigins()[e.origin]) return;
    const msg = e.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'hub_wm_hello' || msg.type === 'hub_store_hello') {
      const res = await this._fetchSyncCatalog();
      if (e.source && typeof e.source.postMessage === 'function') {
        try {
          e.source.postMessage({
            type: 'hub_wm_ready',
            us_item_ids: res.walmart_ids || [],
            count: res.walmart_count || 0,
            top_items: res.top_items || [],
          }, e.origin);
        } catch (_) {}
      }
      return;
    }

    if (msg.type === 'hub_wm_payload' || msg.type === 'hub_store_payload') {
      if (this._hass && this._isRestricted()) return;
      const rawData = msg.data;
      if (!rawData || (typeof rawData !== 'object' && typeof rawData !== 'string')) return;
      const targetStoreId = this._resolveSyncStoreId(e.origin, rawData);
      const storeMeta = this._getStoreMap()[targetStoreId];
      const storeLabel = (storeMeta && (storeMeta.short || storeMeta.name)) || targetStoreId;
      const payloadStr = typeof rawData === 'string' ? rawData : JSON.stringify(rawData, null, 2);
      const itemsList = (rawData && typeof rawData === 'object' && Array.isArray(rawData.items))
        ? rawData.items
        : (Array.isArray(rawData) ? rawData : []);
      const hasRawText = Boolean(rawData && typeof rawData === 'object' && typeof rawData.raw_text === 'string' && rawData.raw_text.trim());

      await this._ensureShoppingModules(); this._openSettingsModal('import');
      if (!this._settingsDraft) return;
      this._settingsDraft.impStoreId = targetStoreId;
      this._settingsDraft.impPayload = payloadStr;
      this._settingsDraft.impFileName = hasRawText && !itemsList.length
        ? `${targetStoreId}_page_text.json`
        : `${targetStoreId}_sync_${itemsList.length}_items.json`;
      this._settingsDraft.impSummary = null;
      this._settingsDraft.impPreview = null;
      this._renderSettingsModal();

      if (e.source && typeof e.source.postMessage === 'function') {
        try {
          e.source.postMessage({
            type: 'hub_wm_ack',
            received: itemsList.length,
            raw_text: Boolean(hasRawText && !itemsList.length),
            store: targetStoreId,
          }, e.origin);
        } catch (_) {}
      }
      if (hasRawText && !itemsList.length) {
        this._toast(`📄 Received ${storeLabel} page text — running AI preview...`, 'info', 3500);
      } else {
        this._toast(`⚡ Received ${itemsList.length} ${storeLabel} item${itemsList.length === 1 ? '' : 's'} — previewing price changes...`, 'info', 3500);
      }
      if (payloadStr.trim()) {
        await this._runHistoryImport(true);
      }
    }
  }

  _stripTrailingSlashes(url) {
    let s = String(url || '');
    while (s.endsWith('/')) s = s.slice(0, -1);
    return s;
  }

  // Build bookmarklet JS source by injecting current HA origin into HubShoppingExtractors.WALMART_BOOKMARKLET_TEMPLATE.
  // Note: the serialized template itself must remain free of single-line comments so javascript: URL execution never truncates.
  _buildWalmartBookmarkletSrc() {
    const haOrigin = (typeof window !== 'undefined' && window.location && window.location.origin)
      ? this._stripTrailingSlashes(window.location.origin)
      : '';
    const tpl = (window.HubShoppingExtractors && window.HubShoppingExtractors.WALMART_BOOKMARKLET_TEMPLATE) || "";
    return tpl
      .replace('"__HA_ORIGIN__"', () => JSON.stringify(haOrigin))
      .replace(/^[ \t]+/gm, '')
      .replace(/\n{2,}/g, '\n');
  }

  // Encode bookmarklet source as a draggable javascript: anchor href
  _buildWalmartBookmarkletHref() {
    return 'javascript:' + encodeURIComponent(this._buildWalmartBookmarkletSrc());
  }

  // ============================================================================
  // ELEMENT LIFECYCLE, TIMERS & BACKGROUND POLLING
  // ============================================================================

  connectedCallback() {
    void this._ensureShoppingModules().catch(() => {});
    this._installPtrGuard();
    this._ensureWmMessageListener();
    if (window.HubCore && typeof window.HubCore.bindLayout === 'function') {
      if (this._layoutUnbind) this._layoutUnbind();
      this._layoutUnbind = window.HubCore.bindLayout(this, (layout) => {
        this._layout = layout;
      });
    }
    if (!this._initialized) {
      this._renderShell(true);
      this._initialized = true;
    }
    this._ensurePollTimer();
    void this._fetchStatus(false);
    void this._maybeSendProactiveWmReady();
  }

  _clearEdPurgeTimer() {
    if (this._edPurgeTimer) {
      clearTimeout(this._edPurgeTimer);
      this._edPurgeTimer = null;
    }
  }

  _clearCatPurgeTimer() {
    if (this._catPurgeTimer) {
      clearTimeout(this._catPurgeTimer);
      this._catPurgeTimer = null;
    }
  }

  // Tear down message listeners, responsive layout hooks, poll/debounce/purge timers, draft state, and all open modals
  disconnectedCallback() {
    if (this._boundOnWindowMessage) {
      window.removeEventListener('message', this._boundOnWindowMessage);
    }
    if (this._layoutUnbind) {
      this._layoutUnbind();
      this._layoutUnbind = null;
    }
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    if (this._autoPriceTimer) {
      clearTimeout(this._autoPriceTimer);
      this._autoPriceTimer = null;
    }
    this._clearEdPurgeTimer();
    this._clearCatPurgeTimer();
    if (this._qtySaveTimers && this._qtySaveTimers.size) {
      for (const entry of this._qtySaveTimers.values()) {
        if (entry && entry.timer) clearTimeout(entry.timer);
      }
      this._qtySaveTimers.clear();
    }
    if (this._pendingDeletes) this._pendingDeletes.clear();
    this._editDraft = null;
    this._scanDraft = null;
    this._settingsDraft = null;
    this._walmartCartDraft = null;
    this._basketsDraft = null;
    this._catalogOpen = false;
    this._catDetailDraft = null;
    this._tripCompletePrompt = null;
    if (window.HubModal) {
      SHOP_PORTAL_IDS.forEach((id) => window.HubModal.closePortal(id, true));
    }
  }

  // Rebuild the shell whenever the authenticated user switches between Kid Mode and Adult Mode
  set hass(hass) {
    const firstHass = !this._hass;
    this._hass = hass;
    const nextModeKey = `${this._isRestricted() ? 'kid' : 'adult'}:${this._currentUserName()}`;
    const modeChanged = this._modeKey !== nextModeKey;

    if (!this._initialized) {
      this._renderShell(true);
      this._initialized = true;
    } else if (modeChanged) {
      this._renderShell(true);
      this._renderContent();
    }
    if (firstHass) {
      this._ensurePollTimer();
      void this._fetchStatus(false);
    }
  }

  // Poll backend every 45s while idle; pauses whenever a modal draft or debounced quantity save is in flight
  _ensurePollTimer() {
    if (this._pollTimer) return;
    this._pollTimer = setInterval(() => {
      if (this._editDraft || this._scanDraft || this._settingsDraft || this._walmartCartDraft || this._basketsDraft || this._catalogOpen || this._catDetailDraft || this._tripCompletePrompt) return;
      if (this._qtySaveTimers && this._qtySaveTimers.size > 0) return;
      void this._fetchStatus(true);
    }, 45000);
  }

  // ============================================================================
  // DATA HELPERS, PRICING / QUANTITY MATH & API TRANSPORT
  // ============================================================================
  _getAisles() {
    return (this._data && Array.isArray(this._data.aisles) && this._data.aisles.length)
      ? this._data.aisles
      : DEFAULT_AISLES;
  }

  _getSettings() {
    const s = (this._data && this._data.settings) || {};
    return {
      store_mode: s.store_mode !== false,
      auto_price: s.auto_price !== false,
      stores: Array.isArray(s.stores) && s.stores.length ? s.stores : DEFAULT_STORES,
    };
  }

  _getStoreMap() {
    const map = {};
    for (const st of this._getSettings().stores) {
      if (st && st.id) map[st.id] = st;
    }
    return map;
  }

  _getAisleMap() {
    const map = {};
    for (const a of this._getAisles()) {
      if (a && a.id) map[a.id] = a;
    }
    return map;
  }

  // Normalize a per-store price record (bare number or { price, source }) into { price, source }
  _parseStorePriceEntry(raw) {
    if (raw == null) return null;
    if (typeof raw === 'number') {
      return Number.isFinite(raw) && raw > 0 ? { price: raw, source: 'est' } : null;
    }
    if (typeof raw === 'object') {
      const p = Number(raw.price);
      if (Number.isFinite(p) && p > 0) {
        return { price: p, source: raw.source === 'exact' ? 'exact' : 'est' };
      }
    }
    return null;
  }

  // Detect package-size strings (e.g. "16 oz", "12 ct") so they are not misread as whole-number item multipliers
  _isPackageSizeStr(s) {
    const txt = String(s == null ? '' : s).trim();
    if (!txt) return false;
    if (/\b(?:fl\.?\s*oz|oz|ounces?|lbs?|pounds?|g|grams?|kg|ml|l|liters?|gal(?:lon)?s?|qt|pt|ct|count|packs?|pk|rolls?|sheets?|pouches?|sticks?|cans?|bottles?|bags?|boxes?|inch(?:es)?|in|sq\.?\s*ft|drops?|pcs?|pieces?)\b/i.test(txt)) {
      return true;
    }
    return /^\d+(?:\.\d+)?(?:fl\.?\s*oz|oz|ounces?|lbs?|pounds?|g|grams?|kg|ml|l|liters?|gal(?:lon)?s?|qt|pt|ct|count|packs?|pk|rolls?|sheets?|pouches?|sticks?|cans?|bottles?|bags?|boxes?|inch(?:es)?|in|sq\.?\s*ft|drops?|pcs?|pieces?)\b/i.test(txt);
  }

  // Resolve whole-number stepper quantity (1..99), treating package-size strings as quantity 1
  _displayQtyNum(it) {
    if (!it) return 1;
    const rawQty = String(it.qty == null ? '' : it.qty).trim();
    if (this._isPackageSizeStr(rawQty)) return 1;
    const leadMatch = rawQty.match(/^(?:[x×]\s*)?(\d+)/i);
    if (leadMatch) {
      const n = Number.parseInt(leadMatch[1], 10);
      if (Number.isFinite(n) && n >= 1) return Math.min(99, n);
    }
    const rawNum = Number.parseInt(it.qty_num, 10);
    if (Number.isFinite(rawNum) && rawNum >= 1) return Math.min(99, rawNum);
    return 1;
  }

  _stepQty(rawQty, rawQtyNum, delta) {
    const step = Math.trunc(Number(delta) || 0);
    const cur = this._displayQtyNum({ qty: rawQty, qty_num: rawQtyNum });
    const next = Math.min(99, Math.max(1, cur + step));
    return { qty: String(next), qty_num: next };
  }

  // Resolve store-specific (or fallback base) unit price and optional quantity-multiplied extended total
  _resolveItemPrice(item, storeFilter = 'all', includeQty = true) {
    const sp = (item && item.store_prices && typeof item.store_prices === 'object') ? item.store_prices : {};
    let unit = null;
    if (storeFilter && storeFilter !== 'all' && storeFilter !== 'any') {
      const hit = this._parseStorePriceEntry(sp[storeFilter]);
      if (hit) unit = hit;
    }
    if (!unit) {
      const baseP = Number(item && item.price);
      if (Number.isFinite(baseP) && baseP > 0) {
        unit = {
          price: baseP,
          source: item && item.price_source === 'exact' ? 'exact' : 'est',
        };
      }
    }
    if (!unit) return null;
    const qtyMult = includeQty ? this._displayQtyNum(item) : 1;
    const extPrice = Math.round(unit.price * qtyMult * 100) / 100;
    return {
      price: extPrice,
      unitPrice: unit.price,
      qtyNum: qtyMult,
      source: unit.source,
    };
  }

  // Identify the cheapest store when an item has verified prices from at least two retailers
  _getBestStoreInfo(item, storeMap) {
    const sp = (item && item.store_prices && typeof item.store_prices === 'object') ? item.store_prices : {};
    const itemStores = Array.isArray(item && item.stores) ? item.stores : [];
    const entries = [];
    for (const [sid, val] of Object.entries(sp)) {
      const parsed = this._parseStorePriceEntry(val);
      if (parsed && parsed.price > 0) {
        entries.push({ sid, price: parsed.price, source: parsed.source });
      }
    }
    if (entries.length < 2 && itemStores.length < 2) return null;
    if (entries.length < 2) return null;
    entries.sort((a, b) => a.price - b.price);
    const best = entries[0];
    const meta = storeMap[best.sid];
    return {
      storeId: best.sid,
      short: meta ? (meta.short || meta.name) : best.sid,
      color: meta ? meta.color : '#34d399',
      price: best.price,
    };
  }

  _fmtMoney(val) {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return '$0.00';
    return `$${n.toFixed(2)}`;
  }

  // Extract leading inline quantity ("2x Milk", "x3 Eggs", "2 Apples") while leaving raw 8-14 digit UPCs and unit-prefixed sizes intact
  _parseInlineQty(rawText) {
    const txt = String(rawText || '').trim();
    if (!txt) return { qty: '', nameQuery: '' };

    const mExplicit = txt.match(/^(\d{1,2})\s*[x×]\s+(\S.*)$/i);
    if (mExplicit) {
      const n = Number.parseInt(mExplicit[1], 10);
      const rest = mExplicit[2].trim();
      if (Number.isFinite(n) && n >= 1 && n <= 99 && rest) {
        return { qty: String(n), nameQuery: rest };
      }
    }

    const mPrefixX = txt.match(/^[x×]\s*(\d{1,2})\s+(\S.*)$/i);
    if (mPrefixX) {
      const n = Number.parseInt(mPrefixX[1], 10);
      const rest = mPrefixX[2].trim();
      if (Number.isFinite(n) && n >= 1 && n <= 99 && rest) {
        return { qty: String(n), nameQuery: rest };
      }
    }

    const compactDigits = txt.replace(/[\s-]+/g, '');
    if (/^[\d\s-]+$/.test(txt) && /^\d{8,14}$/.test(compactDigits) && !/^\d{1,2}\s+\d{8,14}$/.test(txt)) {
      return { qty: '', nameQuery: txt };
    }

    const mPlain = txt.match(/^(\d{1,2})\s+(\S.*)$/);
    if (mPlain) {
      const n = Number.parseInt(mPlain[1], 10);
      const rest = mPlain[2].trim();
      const startsWithUnit = /^(?:fl\.?\s*oz|sq\.?\s*ft|oz|ounces?|lbs?|pounds?|g|grams?|kg|ml|l|liters?|gal(?:lon)?s?|qt|pt|ct|count|packs?|pk|rolls?|sheets?|pouches?|sticks?|cans?|bottles?|bags?|boxes?|inch(?:es)?|in|drops?|pcs?|pieces?|%|percent|of)\b/i.test(rest);
      if (Number.isFinite(n) && n >= 1 && n <= 99 && rest && !startsWithUnit) {
        return { qty: String(n), nameQuery: rest };
      }
    }

    return { qty: '', nameQuery: txt };
  }

  // Detect pure 8-14 digit UPC/EAN barcode input (optionally preceded by an inline quantity)
  _extractPureUpc(rawText) {
    const txt = String(rawText || '').trim();
    if (!txt) return { upc: '', qty: '' };
    const { qty, nameQuery } = this._parseInlineQty(txt);
    const candidate = String(nameQuery || txt).replace(/[\s-]+/g, '');
    if (/^\d{8,14}$/.test(candidate)) {
      return { upc: candidate, qty };
    }
    return { upc: '', qty };
  }

  _formatUpcSource(source) {
    const s = String(source || '').trim().toLowerCase();
    const map = {
      history: 'Local History',
      open_food_facts: 'Open Food Facts',
      upcitemdb: 'UPCitemdb',
      open_products_facts: 'Open Products Facts',
      open_beauty_facts: 'Open Beauty Facts',
    };
    return map[s] || String(source || 'UPC DB');
  }

  // Re-apply in-flight optimistic deletions and debounced quantity changes after a fresh server payload arrives
  _reapplyPendingQtyOverrides() {
    if (this._pendingDeletes && this._pendingDeletes.size && this._data && Array.isArray(this._data.items)) {
      this._data.items = this._data.items.filter((x) => !this._pendingDeletes.has(x.id));
    }
    if (!this._qtySaveTimers || !this._qtySaveTimers.size) return;
    const items = this._data && Array.isArray(this._data.items) ? this._data.items : [];
    for (const [pendingId, entry] of this._qtySaveTimers.entries()) {
      const target = items.find((x) => x.id === pendingId);
      if (target && entry) {
        target.qty = entry.qty;
        target.qty_num = entry.qty_num;
      }
    }
  }

  // Update an item row's stepper, extended price, and parent aisle subtotal in place to avoid full-list DOM churn
  _patchItemQtyDom(itemId) {
    const slot = this.shadowRoot && this.shadowRoot.getElementById('aisleListSlot');
    if (!slot || !this._data || !Array.isArray(this._data.items)) return false;
    const it = this._data.items.find((x) => x.id === itemId);
    if (!it) return false;
    const safeId = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
      ? CSS.escape(String(itemId))
      : String(itemId).replace(/"/g, '\\"');
    const row = slot.querySelector(`.shop-item-row[data-item-id="${safeId}"]`);
    if (!row) return false;

    const qNum = this._displayQtyNum(it);
    const qtyDisplay = String(qNum);
    const atMinQty = qNum <= 1;
    const atMaxQty = qNum >= 99;

    const valEl = row.querySelector('.qty-step-val');
    if (valEl) {
      valEl.textContent = qtyDisplay;
      valEl.setAttribute('title', qtyDisplay);
    }
    const decBtn = row.querySelector('[data-qty-dec]');
    if (decBtn) {
      decBtn.disabled = atMinQty;
      decBtn.classList.toggle('is-min', atMinQty);
    }
    const incBtn = row.querySelector('[data-qty-inc]');
    if (incBtn) {
      incBtn.disabled = atMaxQty;
    }

    const metrics = this._getFilteredMetrics();
    const pInfo = this._resolveItemPrice(it, metrics.filter);
    const priceEl = row.querySelector('.price-badge');
    if (priceEl && pInfo) {
      priceEl.textContent = `${pInfo.source === 'exact' ? '' : 'Est. '}$${pInfo.price.toFixed(2)}`;
    }

    const aisleCard = row.closest('.aisle-card');
    if (aisleCard) {
      const subEl = aisleCard.querySelector('.panel-subtotal');
      const aisleId = aisleCard.querySelector('[data-toggle-aisle]')?.getAttribute('data-toggle-aisle');
      if (subEl && aisleId) {
        const visible = this._getVisibleActiveItems(metrics);
        const aisles = this._getAisles();
        const validAisles = new Set(aisles.map((a) => a.id));
        let aisleTot = 0;
        for (const item of visible) {
          const aid = item.aisle && validAisles.has(item.aisle) ? item.aisle : 'other';
          if (aid !== aisleId) continue;
          const ip = this._resolveItemPrice(item, metrics.filter);
          if (ip) aisleTot += ip.price;
        }
        subEl.textContent = aisleTot > 0 ? this._fmtMoney(aisleTot) : '';
      }
    }
    return true;
  }

  // Optimistically step item quantity and coalesce rapid taps into a single 350ms debounced backend update
  _adjustItemQty(itemId, delta) {
    if (!itemId || !this._data || !Array.isArray(this._data.items)) return;
    const it = this._data.items.find((x) => x.id === itemId);
    if (!it) return;

    const next = this._stepQty(it.qty, it.qty_num, delta);
    if (String(it.qty || '') === next.qty && Number(it.qty_num) === next.qty_num) {
      return;
    }

    it.qty = next.qty;
    it.qty_num = next.qty_num;

    this._renderTopbar();
    this._renderStoreStrip();
    if (!this._patchItemQtyDom(itemId)) {
      this._renderAisleList();
    }
    this._renderStoreBreakdown();
    if (this._catalogOpen) {
      this._renderCatalogBody();
    }

    if (!(this._qtySaveTimers instanceof Map)) {
      this._qtySaveTimers = new Map();
    }
    const prev = this._qtySaveTimers.get(itemId);
    if (prev && prev.timer) clearTimeout(prev.timer);

    const timer = setTimeout(async () => {
      const activeEntry = this._qtySaveTimers.get(itemId);
      if (!activeEntry || activeEntry.timer !== timer) return;
      this._qtySaveTimers.delete(itemId);
      try {
        await this._apiCmd('update', { id: itemId, qty: next.qty }, true);
        if (!this._isRestricted()) {
          this._renderTopbar();
          this._renderStoreStrip();
          if (!this._patchItemQtyDom(itemId)) {
            this._renderAisleList();
          }
          this._renderStoreBreakdown();
        }
      } catch (err) {
        this._toast(`⚠️ ${err.message}`, 'error');
        await this._fetchStatus(true);
      }
    }, 350);

    this._qtySaveTimers.set(itemId, { timer, qty: next.qty, qty_num: next.qty_num });
  }

  // Optimistically remove an item (canceling any pending qty timer) and resync on backend failure
  async _deleteItemById(itemId) {
    if (!itemId) return;
    if (this._qtySaveTimers && this._qtySaveTimers.has(itemId)) {
      const pending = this._qtySaveTimers.get(itemId);
      if (pending && pending.timer) clearTimeout(pending.timer);
      this._qtySaveTimers.delete(itemId);
    }
    if (!(this._pendingDeletes instanceof Set)) {
      this._pendingDeletes = new Set();
    }
    this._pendingDeletes.add(itemId);

    let itemName = '';
    if (this._data && Array.isArray(this._data.items)) {
      const target = this._data.items.find((x) => x.id === itemId);
      if (target) {
        itemName = String(target.name || '').trim();
        this._data.items = this._data.items.filter((x) => x.id !== itemId);
        this._renderContent();
      }
    }
    this._toast(itemName ? `🗑️ Removed ${itemName}` : '🗑️ Item removed');
    try {
      await this._apiCmd('delete', { id: itemId });
    } catch (err) {
      this._pendingDeletes.delete(itemId);
      this._toast(`⚠️ ${err.message}`, 'error');
      await this._fetchStatus(true);
      return;
    }
    this._pendingDeletes.delete(itemId);
  }

  // Dispatch a shopping_hub backend command (auto-switches GET -> POST for large payloads) and refresh local state for mutating commands
  async _apiCmd(cmd, params = {}, silent = false) {
    let json;
    if (window.HubApi && typeof window.HubApi.request === 'function') {
      json = await window.HubApi.request('shopping_hub', { ...(params || {}), cmd }, { maxQueryLen: 2400 });
    } else {
      const qs = new URLSearchParams({ action: 'shopping_hub', cmd });
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) {
          qs.set(k, String(v));
        }
      }
      qs.set('_t', String(Date.now()));
      let resp;
      if (qs.toString().length > 2400 || (params && Array.isArray(params.items))) {
        resp = await fetch(`/api/home_hub/status?action=shopping_hub&cmd=${encodeURIComponent(cmd)}&_t=${Date.now()}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
        });
      } else {
        resp = await fetch(`/api/home_hub/status?${qs.toString()}`, { cache: 'no-store' });
      }
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      json = await resp.json();
    }
    if (!json || json.ok === false) {
      throw new Error((json && (json.error || json.note)) || `Command ${cmd} failed`);
    }
    if (cmd !== 'meal_suggest' && cmd !== 'walmart_ids' && cmd !== 'sync_catalog' && cmd !== 'catalog' && cmd !== 'lookup_upc' && !cmd.startsWith('mealie_') && Array.isArray(json.items)) {
      this._data = json;
      this._reapplyPendingQtyOverrides();
      this._error = '';
      if (!silent) this._renderContent();
    } else if (json.status && Array.isArray(json.status.items)) {
      this._data = json.status;
      this._reapplyPendingQtyOverrides();
      this._error = '';
      if (!silent) this._renderContent();
    }
    if (cmd === 'add' || cmd === 'approve_kid' || cmd === 'bulk_add') {
      this._scheduleAutoPriceRefresh();
    }
    return json;
  }

  // Prefer HA WebSocket service call with return_response for large payloads (e.g. photo scans, imports); fall back to HTTP POST
  async _callShoppingWsOrPost(serviceName, httpCmd, serviceData) {
    if (window.HubApi && typeof window.HubApi.serviceOrPost === 'function') {
      const json = await window.HubApi.serviceOrPost(this._hass, serviceName, 'shopping_hub', httpCmd, serviceData);
      if (!json || json.ok === false) {
        throw new Error((json && (json.error || json.note)) || `Command ${httpCmd} failed`);
      }
      return json;
    }
    if (this._hass && typeof this._hass.callWS === 'function') {
      try {
        const wsRes = await this._hass.callWS({
          type: 'call_service',
          domain: 'home_hub',
          service: serviceName,
          service_data: serviceData,
          return_response: true,
        });
        const res = (wsRes && wsRes.response) || wsRes;
        if (res && typeof res === 'object') {
          if (res.ok === false) {
            throw new Error(res.error || res.note || `${serviceName} failed`);
          }
          return res;
        }
      } catch (wsErr) {
        const msg = String((wsErr && wsErr.message) || '');
        if (!/not found|unknown|unable to find service/i.test(msg)) {
          throw wsErr;
        }
      }
    }
    const resp = await fetch(`/api/home_hub/status?action=shopping_hub&cmd=${encodeURIComponent(httpCmd)}&_t=${Date.now()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(serviceData),
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const json = await resp.json();
    if (!json || json.ok === false) {
      throw new Error((json && (json.error || json.note)) || `Command ${httpCmd} failed`);
    }
    return json;
  }

  // Schedule a deferred silent refresh after adds so background price enrichment appears without interrupting active modals
  _scheduleAutoPriceRefresh() {
    if (this._autoPriceTimer) clearTimeout(this._autoPriceTimer);
    if (!this._getSettings().auto_price) return;
    this._autoPriceTimer = setTimeout(() => {
      this._autoPriceTimer = null;
      if (!this._editDraft && !this._scanDraft && !this._settingsDraft && !this._walmartCartDraft && !this._basketsDraft && !this._catalogOpen && !this._catDetailDraft && !this._tripCompletePrompt) {
        void this._fetchStatus(true);
      }
    }, 3500);
  }

  async _fetchStatus(silent = false) {
    if (this._loading && silent) return;
    if (!silent && !this._data) {
      this._loading = true;
      this._renderContent();
    }
    try {
      await this._apiCmd('status', {}, true);
    } catch (err) {
      if (!this._data) {
        this._error = err.message || 'Unable to load shopping list';
      } else if (!silent) {
        this._toast(`⚠️ ${err.message || 'Could not sync shopping list'}`, 'error');
      }
    } finally {
      this._loading = false;
      this._renderContent();
    }
  }

  // Add multiple items in one round-trip (used by AI scanner, starter baskets, and Mealie recipe imports)
  async _bulkAddItems(items, addedBy) {
    if (!items || !items.length) return;
    if (window.HubApi && typeof window.HubApi.serviceOrPost === 'function') {
      const payload = await window.HubApi.serviceOrPost(
        this._hass,
        'shopping_bulk_add',
        'shopping_hub',
        'bulk_add',
        { items, added_by: addedBy },
      );
      if (payload && payload.ok === false) {
        throw new Error(payload.error || payload.note || 'Bulk add failed');
      }
      if (payload && Array.isArray(payload.items)) {
        this._data = payload;
        this._renderContent();
        this._scheduleAutoPriceRefresh();
        return payload;
      }
      await this._fetchStatus(true);
      return payload;
    }
    const jsonStr = JSON.stringify(items);
    if (this._hass && typeof this._hass.callWS === 'function') {
      try {
        const wsRes = await this._hass.callWS({
          type: 'call_service',
          domain: 'home_hub',
          service: 'shopping_bulk_add',
          service_data: { items, added_by: addedBy },
          return_response: true,
        });
        const payload = (wsRes && wsRes.response) || wsRes;
        if (payload && Array.isArray(payload.items)) {
          this._data = payload;
          this._renderContent();
          this._scheduleAutoPriceRefresh();
          return payload;
        }
        await this._fetchStatus(true);
        return payload;
      } catch (_) {
        // Fallback to HTTP bulk_add
      }
    }
    return this._apiCmd('bulk_add', {
      items_json: jsonStr,
      added_by: addedBy,
    });
  }

  // ============================================================================
  // SHELL STYLES, LAYOUT RENDERING & INPUT EVENT WIRING
  // ============================================================================
  _getBaseCss() {
    return `
      ${window.HubUI ? window.HubUI.BASE_CSS : ''}
      :host { padding: clamp(8px, 1.8vw, 18px); }

      .shop-shell {
        max-width: 1340px;
        margin: 0 auto;
        display: flex;
        flex-direction: column;
        gap: 12px;
        min-width: 0;
      }
      .shop-shell.kid-shell {
        max-width: 780px;
      }

      .shop-topbar, .sh-shop-panel, .shop-card {
        background: var(--ht-card-bg, linear-gradient(155deg, rgba(18, 26, 46, 0.90), rgba(10, 15, 28, 0.95)));
        border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.20));
        border-radius: 20px;
        box-shadow: 0 10px 30px rgba(2, 6, 23, 0.35);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        min-width: 0;
      }

      /* Executive Header */
      .shop-topbar {
        padding: 14px 16px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
      }
      .shop-title-block {
        display: flex;
        flex-direction: column;
        gap: 8px;
        min-width: 0;
        flex: 1 1 320px;
      }
      .shop-title-row {
        display: flex;
        align-items: center;
        gap: 10px;
        flex-wrap: wrap;
      }
      .shop-title {
        font-size: clamp(19px, 2.5vw, 24px);
        font-weight: 900;
        letter-spacing: -0.02em;
        color: var(--ht-title-color, #ffffff);
        margin: 0;
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .shop-filter-tag {
        font-size: 11px;
        font-weight: 800;
        padding: 3px 9px;
        border-radius: 999px;
        background: rgba(56, 189, 248, 0.18);
        border: 1px solid rgba(56, 189, 248, 0.42);
        color: #bae6fd;
        cursor: pointer;
      }
      .shop-kpi-row {
        display: flex;
        align-items: center;
        gap: 7px;
        flex-wrap: wrap;
      }
      .shop-kpi-pill {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 4px 10px;
        border-radius: 999px;
        font-size: 12px;
        font-weight: 800;
        background: rgba(255, 255, 255, 0.06);
        border: 1px solid rgba(148, 163, 184, 0.22);
        color: #e2e8f0;
        font-variant-numeric: tabular-nums;
      }
      .shop-kpi-pill.est {
        background: rgba(245, 158, 11, 0.14);
        border-color: rgba(251, 191, 36, 0.35);
        color: #fde68a;
      }
      .shop-kpi-pill.cart {
        background: rgba(16, 185, 129, 0.16);
        border-color: rgba(52, 211, 153, 0.38);
        color: #a7f3d0;
      }
      .shop-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .shop-btn {
        appearance: none;
        border: 1px solid rgba(148, 163, 184, 0.24);
        background: rgba(255, 255, 255, 0.07);
        color: #f8fafc;
        border-radius: 12px;
        padding: 9px 13px;
        min-height: 40px;
        font-size: 13px;
        font-weight: 800;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        transition: transform 0.1s ease, background 0.15s ease, border-color 0.15s ease;
        white-space: nowrap;
      }
      .shop-btn:hover { background: rgba(255, 255, 255, 0.13); }
      .shop-btn:active { transform: scale(0.96); }
      .shop-btn:disabled { opacity: 0.55; cursor: not-allowed; }
      .shop-btn.primary {
        background: var(--ht-accent-grad, linear-gradient(135deg, #0ea5e9, #2563eb));
        border-color: var(--ht-accent, #38bdf8);
        box-shadow: 0 4px 16px var(--ht-accent-glow, rgba(56, 189, 248, 0.32));
        color: #ffffff;
      }
      .shop-btn.success {
        background: linear-gradient(135deg, #059669, #10b981);
        border-color: rgba(110, 231, 183, 0.65);
        color: #ffffff;
      }
      .shop-btn.danger {
        background: rgba(220, 38, 38, 0.22);
        border-color: rgba(248, 113, 113, 0.45);
        color: #fecaca;
      }
      .shop-btn.walmart {
        background: linear-gradient(135deg, #0071ce, #0053a0);
        border-color: rgba(56, 189, 248, 0.72);
        box-shadow: 0 4px 14px rgba(0, 113, 206, 0.34);
        color: #ffffff;
      }
      .shop-btn.walmart:hover {
        background: linear-gradient(135deg, #0b82e6, #0062bd);
      }
      .shop-btn.sm {
        padding: 6px 10px;
        min-height: 34px;
        font-size: 12px;
        border-radius: 10px;
      }

      /* Kids Requests Banner (Adult Mode) */
      .kids-banner {
        background: linear-gradient(145deg, rgba(168, 85, 247, 0.20), rgba(236, 72, 153, 0.14));
        border: 1px solid rgba(244, 114, 182, 0.45);
        border-radius: 18px;
        padding: 12px 14px;
        display: flex;
        flex-direction: column;
        gap: 9px;
      }
      .kids-banner-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 13.5px;
        font-weight: 900;
        color: #fdf2f8;
      }
      .kids-req-list {
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .kids-req-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
        padding: 9px 11px;
        border-radius: 13px;
        background: rgba(15, 23, 42, 0.62);
        border: 1px solid rgba(244, 114, 182, 0.28);
      }
      .kids-req-info {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        min-width: 0;
        flex: 1 1 200px;
      }
      .kid-who-pill {
        font-size: 11px;
        font-weight: 800;
        padding: 3px 9px;
        border-radius: 999px;
        background: rgba(236, 72, 153, 0.25);
        border: 1px solid rgba(244, 114, 182, 0.5);
        color: #fbcfe8;
      }
      .kid-req-name {
        font-size: 14px;
        font-weight: 800;
        color: #ffffff;
      }
      .kid-req-note {
        font-size: 12px;
        color: #cbd5e1;
      }
      .kids-req-btns {
        display: flex;
        align-items: center;
        gap: 6px;
      }

      /* Quick-Add + Autocomplete */
      .shop-quick-card {
        padding: 12px 14px;
        position: relative;
        z-index: 25;
      }
      .quick-add-row {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .quick-add-actions {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .quick-input-wrap {
        position: relative;
        flex: 1 1 auto;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 6px;
        background: rgba(2, 6, 23, 0.54);
        border: 1px solid rgba(148, 163, 184, 0.28);
        border-radius: 14px;
        padding: 4px 8px 4px 12px;
        transition: border-color 0.16s ease, box-shadow 0.16s ease;
      }
      .quick-input-wrap:focus-within {
        border-color: var(--ht-accent, #38bdf8);
        box-shadow: 0 0 0 2px var(--ht-accent-glow, rgba(56, 189, 248, 0.22));
      }
      .quick-input {
        width: 100%;
        min-width: 0;
        border: none;
        background: transparent;
        color: #f8fafc;
        font-size: 15px;
        font-weight: 600;
        padding: 7px 0;
        outline: none;
      }
      .quick-input::placeholder { color: #94a3b8; }
      .quick-store-tag {
        flex-shrink: 0;
        appearance: none;
        border: 1px solid rgba(148, 163, 184, 0.35);
        background: rgba(255, 255, 255, 0.08);
        color: #e2e8f0;
        border-radius: 999px;
        padding: 4px 9px;
        font-size: 11px;
        font-weight: 800;
        cursor: pointer;
        white-space: nowrap;
      }
      .quick-store-tag.on {
        background: rgba(52, 211, 153, 0.22);
        border-color: rgba(52, 211, 153, 0.55);
        color: #a7f3d0;
      }

      .shop-ac-list {
        position: absolute;
        left: 14px;
        right: 14px;
        top: calc(100% - 4px);
        background: rgba(11, 17, 32, 0.98);
        border: 1px solid var(--ht-accent, rgba(56, 189, 248, 0.45));
        border-radius: 15px;
        box-shadow: 0 18px 40px rgba(0, 0, 0, 0.72);
        max-height: 280px;
        overflow-y: auto;
        z-index: 60;
        padding: 6px;
        display: none;
        flex-direction: column;
        gap: 4px;
      }
      .shop-ac-list.open { display: flex; }
      .shop-ac-upc-row {
        appearance: none;
        border: 1px solid rgba(56, 189, 248, 0.45);
        background: linear-gradient(135deg, rgba(14, 165, 233, 0.22), rgba(37, 99, 235, 0.16));
        color: #f0f9ff;
        border-radius: 10px;
        padding: 9px 11px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        cursor: pointer;
        text-align: left;
        width: 100%;
        transition: background 0.14s ease, border-color 0.14s ease;
      }
      .shop-ac-upc-row:hover {
        background: linear-gradient(135deg, rgba(14, 165, 233, 0.34), rgba(37, 99, 235, 0.26));
        border-color: rgba(125, 211, 252, 0.72);
      }
      .shop-ac-upc-sub {
        font-size: 11px;
        font-weight: 700;
        color: #bae6fd;
      }
      .shop-ac-row {
        display: flex;
        align-items: center;
        gap: 4px;
        border-radius: 10px;
        border: 1px solid transparent;
        background: rgba(255, 255, 255, 0.03);
        transition: background 0.12s ease, border-color 0.12s ease;
      }
      .shop-ac-row:hover {
        background: rgba(56, 189, 248, 0.14);
        border-color: rgba(56, 189, 248, 0.35);
      }
      .shop-ac-item {
        appearance: none;
        border: none;
        background: transparent;
        color: #f8fafc;
        border-radius: 10px;
        padding: 8px 6px 8px 10px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        cursor: pointer;
        text-align: left;
        flex: 1 1 auto;
        min-width: 0;
      }
      .ac-purge-btn {
        appearance: none;
        border: 1px solid transparent;
        background: transparent;
        color: #64748b;
        width: 28px;
        height: 28px;
        border-radius: 8px;
        margin-right: 5px;
        flex-shrink: 0;
        cursor: pointer;
        font-size: 12px;
        font-weight: 900;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
      }
      .ac-purge-btn:hover {
        background: rgba(239, 68, 68, 0.24);
        border-color: rgba(248, 113, 113, 0.48);
        color: #fecaca;
      }
      .shop-ac-left {
        display: flex;
        align-items: center;
        gap: 9px;
        min-width: 0;
        flex: 1;
      }
      .shop-ac-text-col {
        display: flex;
        flex-direction: column;
        gap: 3px;
        min-width: 0;
        flex: 1;
      }
      .shop-ac-name {
        font-size: 13.5px;
        font-weight: 800;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .shop-ac-claims {
        display: flex;
        align-items: center;
        gap: 4px;
        flex-wrap: wrap;
      }
      .shop-ac-meta {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
        font-size: 11.5px;
        font-weight: 700;
        color: #cbd5e1;
      }

      /* Store Filter Strip */
      .shop-store-strip {
        display: flex;
        align-items: center;
        gap: 7px;
        overflow-x: auto;
        scrollbar-width: none;
        padding: 2px 2px 4px;
        max-width: 100%;
      }
      .shop-store-strip::-webkit-scrollbar { display: none; }
      .shop-store-pill {
        flex-shrink: 0;
        appearance: none;
        border: 1px solid rgba(148, 163, 184, 0.22);
        background: rgba(15, 23, 42, 0.72);
        color: #cbd5e1;
        border-radius: 999px;
        padding: 7px 12px;
        min-height: 36px;
        font-size: 12px;
        font-weight: 800;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        white-space: nowrap;
        transition: all 0.14s ease;
      }
      .shop-store-pill:hover { background: rgba(30, 41, 59, 0.9); color: #ffffff; }
      .shop-store-pill.active {
        color: #ffffff;
        background: rgba(255, 255, 255, 0.14);
        border-color: var(--pill-col, #38bdf8);
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
      }
      .store-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        flex-shrink: 0;
      }
      .pill-sub {
        font-size: 10.5px;
        opacity: 0.85;
        font-variant-numeric: tabular-nums;
      }

      /* Desktop 2-Column Layout */
      .shop-main-grid {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: 12px;
        align-items: start;
      }
      @media (min-width: 1081px) {
        .shop-main-grid {
          grid-template-columns: minmax(0, 1.7fr) minmax(290px, 0.9fr);
          gap: 14px;
        }
        .shop-side-col {
          position: sticky;
          top: 14px;
        }
      }
      .shop-main-col, .shop-side-col {
        display: flex;
        flex-direction: column;
        gap: 12px;
        min-width: 0;
      }

      /* Collapsible Cards (Staples, Aisles, In Cart) */
      .sh-shop-panel {
        padding: 12px 14px;
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .panel-toggle-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        cursor: pointer;
        user-select: none;
        padding: 2px 0;
      }
      .panel-head-left {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 7px;
        min-width: 0;
      }
      .panel-head-title {
        font-size: 14.5px;
        font-weight: 900;
        color: #f8fafc;
      }
      .panel-count-pill {
        font-size: 11px;
        font-weight: 800;
        padding: 2px 8px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.08);
        border: 1px solid rgba(148, 163, 184, 0.22);
        color: #cbd5e1;
      }
      .panel-head-right {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-shrink: 0;
      }
      .panel-subtotal {
        font-size: 12px;
        font-weight: 800;
        color: #fde68a;
        font-variant-numeric: tabular-nums;
      }
      .chev-icon {
        font-size: 12px;
        color: #94a3b8;
        transition: transform 0.16s ease;
      }
      .collapsed .chev-icon { transform: rotate(-90deg); }

      /* Weekly Staples Shelf (Searchable, Filterable, Categorized) */
      .staples-store-pill {
        background: rgba(56, 189, 248, 0.16);
        color: #7dd3fc;
        border: 1px solid rgba(56, 189, 248, 0.32);
      }
      .staples-trim-btn {
        appearance: none;
        border: 1px solid rgba(148, 163, 184, 0.28);
        background: rgba(255, 255, 255, 0.06);
        color: #cbd5e1;
        border-radius: 999px;
        padding: 4px 10px;
        min-height: 28px;
        font-size: 11.5px;
        font-weight: 800;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        white-space: nowrap;
        transition: all 0.14s ease;
      }
      .staples-trim-btn:hover {
        background: rgba(255, 255, 255, 0.12);
        color: #f8fafc;
      }
      .staples-trim-btn.active {
        background: rgba(245, 158, 11, 0.22);
        border-color: rgba(251, 191, 36, 0.58);
        color: #fde68a;
        box-shadow: 0 2px 10px rgba(245, 158, 11, 0.22);
      }
      .staples-open-wrap {
        display: flex;
        flex-direction: column;
        gap: 9px;
        min-width: 0;
      }
      .staples-trim-hint {
        font-size: 11.5px;
        font-weight: 700;
        color: #fde68a;
        background: rgba(245, 158, 11, 0.13);
        border: 1px solid rgba(251, 191, 36, 0.34);
        border-radius: 10px;
        padding: 6px 10px;
        line-height: 1.3;
      }
      .staples-controls {
        display: flex;
        flex-direction: column;
        gap: 7px;
        min-width: 0;
      }
      .staples-select-row {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 7px;
        align-items: center;
      }
      .staples-select-row.single {
        grid-template-columns: minmax(0, 1fr);
      }
      .staples-select-row.has-reset {
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
      }
      .staples-select-row.single.has-reset {
        grid-template-columns: minmax(0, 1fr) auto;
      }
      .staples-select {
        appearance: none;
        -webkit-appearance: none;
        width: 100%;
        min-width: 0;
        height: 34px;
        border-radius: 10px;
        border: 1px solid rgba(148, 163, 184, 0.28);
        background-color: rgba(15, 23, 42, 0.86);
        background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%2394a3b8' stroke-width='2.6' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E");
        background-repeat: no-repeat;
        background-position: right 10px center;
        color: #e2e8f0;
        font-size: 12px;
        font-weight: 800;
        padding: 0 28px 0 10px;
        cursor: pointer;
        outline: none;
        text-overflow: ellipsis;
        transition: border-color 0.14s ease, background-color 0.14s ease;
      }
      .staples-select:hover,
      .staples-select:focus {
        border-color: var(--ht-accent, #38bdf8);
      }
      .staples-select.active {
        border-color: var(--ht-accent, #38bdf8);
        background-color: rgba(56, 189, 248, 0.15);
        color: #ffffff;
      }
      .staples-select option {
        background: #0f172a;
        color: #f8fafc;
        font-weight: 700;
      }
      .staples-reset-pill {
        appearance: none;
        height: 34px;
        padding: 0 10px;
        border-radius: 10px;
        border: 1px solid rgba(239, 68, 68, 0.36);
        background: rgba(239, 68, 68, 0.14);
        color: #fca5a5;
        font-size: 11.5px;
        font-weight: 800;
        cursor: pointer;
        white-space: nowrap;
        flex-shrink: 0;
      }
      .staples-reset-pill:hover {
        background: rgba(239, 68, 68, 0.24);
        color: #ffffff;
      }
      @media (min-width: 681px) {
        .shop-store-strip,
        .dietary-claims-strip {
          flex-wrap: wrap;
          overflow-x: visible;
          padding-bottom: 2px;
        }
      }
      .staples-aisle-pill {
        flex-shrink: 0;
        appearance: none;
        border: 1px solid rgba(148, 163, 184, 0.24);
        background: rgba(15, 23, 42, 0.68);
        color: #cbd5e1;
        border-radius: 999px;
        padding: 5px 10px;
        min-height: 30px;
        font-size: 11.5px;
        font-weight: 800;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        white-space: nowrap;
        transition: all 0.13s ease;
      }
      .staples-aisle-pill:hover {
        background: rgba(30, 41, 59, 0.9);
        color: #ffffff;
      }
      .staples-aisle-pill.active {
        color: #ffffff;
        background: var(--ht-accent-grad, linear-gradient(135deg, #0ea5e9, #2563eb));
        border-color: var(--ht-accent, #38bdf8);
        box-shadow: 0 3px 10px rgba(14, 165, 233, 0.28);
      }
      .staples-body {
        display: flex;
        flex-direction: column;
        gap: 10px;
        min-width: 0;
      }
      .staples-scroll-box {
        max-height: 360px;
        overflow-y: auto;
        -webkit-overflow-scrolling: touch;
        padding-right: 2px;
      }
      .staples-scroll-box.expanded {
        max-height: none;
        overflow-y: visible;
      }
      .staples-cat-group {
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      .staples-cat-head {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 11px;
        font-weight: 800;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: #94a3b8;
        padding: 1px 2px;
      }
      .staples-cat-head::after {
        content: '';
        flex: 1 1 auto;
        height: 1px;
        background: rgba(148, 163, 184, 0.16);
      }
      .staples-wrap {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .staple-chip {
        appearance: none;
        border: 1px solid rgba(148, 163, 184, 0.24);
        background: rgba(255, 255, 255, 0.05);
        color: #e2e8f0;
        border-radius: 999px;
        padding: 5px 10px;
        min-height: 33px;
        max-width: 100%;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        text-align: left;
        transition: all 0.12s ease;
      }
      .staple-chip:hover { background: rgba(56, 189, 248, 0.16); border-color: rgba(56, 189, 248, 0.4); }
      .staple-chip:active { transform: scale(0.95); }
      .staple-chip.on-list {
        background: rgba(16, 185, 129, 0.16);
        border-color: rgba(52, 211, 153, 0.45);
        color: #a7f3d0;
      }
      .staple-chip.trim-mode {
        background: rgba(239, 68, 68, 0.11);
        border-color: rgba(248, 113, 113, 0.45);
        color: #fecaca;
      }
      .staple-chip.trim-mode:hover {
        background: rgba(239, 68, 68, 0.22);
        border-color: rgba(248, 113, 113, 0.72);
      }
      .staple-name {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .staple-brand {
        font-size: 10.5px;
        font-weight: 700;
        opacity: 0.68;
        flex-shrink: 0;
      }
      .staple-claim-emojis {
        font-size: 11px;
        line-height: 1;
        flex-shrink: 0;
      }
      .staple-price {
        font-size: 10.5px;
        font-weight: 800;
        color: #fde68a;
        font-variant-numeric: tabular-nums;
        flex-shrink: 0;
        opacity: 0.92;
      }
      .staple-check {
        font-size: 11px;
        font-weight: 900;
        color: #34d399;
        flex-shrink: 0;
      }
      .staple-trim-x {
        font-size: 10.5px;
        font-weight: 900;
        color: #fca5a5;
        background: rgba(239, 68, 68, 0.22);
        border-radius: 999px;
        width: 17px;
        height: 17px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .staple-purge-btn {
        font-size: 10px;
        line-height: 1;
        color: #fee2e2;
        background: rgba(220, 38, 38, 0.36);
        border: 1px solid rgba(248, 113, 113, 0.56);
        border-radius: 999px;
        width: 19px;
        height: 19px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        cursor: pointer;
        margin-left: 1px;
        transition: background 0.12s ease, border-color 0.12s ease, transform 0.1s ease;
      }
      .staple-purge-btn:hover {
        background: rgba(220, 38, 38, 0.78);
        border-color: #fca5a5;
        transform: scale(1.08);
      }
      .staples-empty {
        text-align: center;
        padding: 16px 10px;
        color: #94a3b8;
        font-size: 12.5px;
        font-weight: 700;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 9px;
      }
      .staples-footer {
        display: flex;
        justify-content: center;
        padding-top: 2px;
      }

      /* Aisle Groups & Item Rows */
      .aisles-stack {
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .aisle-card {
        padding: 11px 12px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .aisle-items {
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .shop-swipe-shell {
        position: relative;
        overflow: hidden;
        border-radius: 14px;
      }
      .shop-swipe-bg {
        position: absolute;
        inset: 0;
        border-radius: 14px;
        background: linear-gradient(90deg, rgba(220, 38, 38, 0.85), rgba(239, 68, 68, 0.96));
        display: flex;
        align-items: center;
        justify-content: flex-end;
        padding-right: 18px;
        color: #fff;
        font-weight: 900;
        font-size: 13px;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.14s ease;
      }
      .shop-swipe-shell.is-swiping .shop-swipe-bg,
      .shop-swipe-shell.is-open .shop-swipe-bg {
        opacity: 1;
        pointer-events: auto;
      }
      .shop-swipe-del-btn {
        appearance: none;
        border: none;
        background: transparent;
        color: #ffffff;
        font-size: 13px;
        font-weight: 900;
        padding: 8px 6px;
        border-radius: 10px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        white-space: nowrap;
      }
      .shop-swipe-del-btn:active {
        transform: scale(0.95);
      }
      .shop-item-row {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 9px;
        min-height: 58px;
        border-radius: 14px;
        background: rgba(255, 255, 255, 0.035);
        border: 1px solid rgba(148, 163, 184, 0.14);
        transition: background 0.14s ease, border-color 0.14s ease;
        min-width: 0;
      }
      .shop-item-row:hover {
        background: rgba(255, 255, 255, 0.065);
        border-color: rgba(148, 163, 184, 0.28);
      }
      .shop-swipe-shell .shop-item-row {
        position: relative;
        z-index: 1;
        background: #151e31;
        transition: transform 0.18s ease, background 0.14s ease, border-color 0.14s ease;
        touch-action: pan-y;
      }
      .shop-swipe-shell .shop-item-row:hover {
        background: #1b263d;
      }
      .shop-swipe-shell.is-swiping .shop-item-row {
        transition: none;
      }
      .shop-check-hit {
        appearance: none;
        width: 38px;
        height: 38px;
        flex-shrink: 0;
        border: none;
        background: transparent;
        padding: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
      }
      .shop-check-circle {
        width: 26px;
        height: 26px;
        border-radius: 50%;
        border: 2px solid rgba(148, 163, 184, 0.65);
        background: rgba(2, 6, 23, 0.35);
        display: flex;
        align-items: center;
        justify-content: center;
        color: transparent;
        font-size: 14px;
        font-weight: 900;
        transition: all 0.14s ease;
      }
      .shop-check-hit:hover .shop-check-circle {
        border-color: #34d399;
        color: rgba(52, 211, 153, 0.55);
      }
      .shop-check-hit.checked .shop-check-circle {
        background: linear-gradient(135deg, #059669, #10b981);
        border-color: #6ee7b7;
        color: #ffffff;
      }
      .shop-thumb-wrap {
        width: 40px;
        height: 40px;
        border-radius: 10px;
        overflow: hidden;
        flex-shrink: 0;
        background: rgba(255, 255, 255, 0.07);
        border: 1px solid rgba(148, 163, 184, 0.18);
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .shop-thumb {
        width: 40px;
        height: 40px;
        object-fit: cover;
        display: block;
      }
      .shop-thumb-emoji { font-size: 20px; line-height: 1; }

      .shop-item-mid {
        flex: 1 1 auto;
        min-width: 0;
        cursor: pointer;
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 2px 0;
      }
      .shop-item-top {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
        min-width: 0;
      }
      .shop-item-name {
        font-size: 14.5px;
        font-weight: 800;
        color: #f8fafc;
        line-height: 1.25;
        overflow-wrap: anywhere;
      }
      .shop-item-row.is-checked .shop-item-name {
        text-decoration: line-through;
        color: #94a3b8;
      }
      .shop-qty-pill {
        font-size: 11px;
        font-weight: 800;
        padding: 1px 7px;
        border-radius: 999px;
        background: rgba(56, 189, 248, 0.16);
        border: 1px solid rgba(56, 189, 248, 0.34);
        color: #bae6fd;
        white-space: nowrap;
      }
      .shop-brand-pill {
        font-size: 11px;
        font-weight: 700;
        color: #cbd5e1;
        background: rgba(255, 255, 255, 0.06);
        padding: 1px 7px;
        border-radius: 999px;
      }
      .shop-item-meta {
        display: flex;
        align-items: center;
        gap: 5px;
        flex-wrap: wrap;
        font-size: 11.5px;
        color: #94a3b8;
      }
      .shop-note-txt {
        color: #cbd5e1;
        font-style: italic;
        overflow-wrap: anywhere;
      }
      .shop-by-tag {
        font-size: 10.5px;
        font-weight: 700;
        color: #94a3b8;
      }
      .store-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 10.5px;
        font-weight: 800;
        padding: 1px 7px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.72);
        border: 1px solid rgba(148, 163, 184, 0.28);
        color: #e2e8f0;
      }

      .qty-stepper {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        flex-shrink: 0;
        background: rgba(2, 6, 23, 0.56);
        border: 1px solid rgba(148, 163, 184, 0.24);
        border-radius: 11px;
        padding: 2px;
        min-width: 0;
      }
      .qty-step-btn {
        appearance: none;
        border: none;
        background: rgba(255, 255, 255, 0.08);
        color: #f8fafc;
        width: 28px;
        height: 28px;
        border-radius: 8px;
        font-size: 15px;
        font-weight: 900;
        line-height: 1;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        transition: background 0.12s ease, transform 0.1s ease, opacity 0.12s ease;
      }
      .qty-step-btn:hover:not(:disabled) {
        background: rgba(56, 189, 248, 0.26);
      }
      .qty-step-btn:active:not(:disabled) {
        transform: scale(0.92);
      }
      .qty-step-btn:disabled,
      .qty-step-btn.is-min {
        opacity: 0.34;
        cursor: default;
        background: rgba(255, 255, 255, 0.03);
      }
      .qty-step-val {
        min-width: 22px;
        max-width: 76px;
        padding: 0 4px;
        text-align: center;
        font-size: 12.5px;
        font-weight: 800;
        font-variant-numeric: tabular-nums;
        color: #f8fafc;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .quick-qty-stepper {
        height: 40px;
        padding: 3px;
        border-radius: 12px;
      }
      .quick-qty-stepper .qty-step-btn {
        width: 30px;
        height: 32px;
      }
      .shop-item-right {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
        min-width: 0;
      }
      .price-col {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 3px;
      }
      .price-badge {
        font-size: 12px;
        font-weight: 800;
        padding: 3px 8px;
        border-radius: 999px;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .price-badge.exact {
        background: rgba(16, 185, 129, 0.22);
        border: 1px solid rgba(52, 211, 153, 0.55);
        color: #a7f3d0;
      }
      .price-badge.est {
        background: rgba(245, 158, 11, 0.14);
        border: 1px solid rgba(251, 191, 36, 0.35);
        color: #fde68a;
      }
      .best-badge {
        font-size: 10px;
        font-weight: 800;
        padding: 1px 6px;
        border-radius: 999px;
        background: rgba(52, 211, 153, 0.16);
        border: 1px solid rgba(52, 211, 153, 0.42);
        color: #6ee7b7;
        white-space: nowrap;
      }
      .edit-dots-btn {
        appearance: none;
        width: 34px;
        height: 36px;
        border-radius: 10px;
        border: 1px solid rgba(148, 163, 184, 0.2);
        background: rgba(255, 255, 255, 0.05);
        color: #cbd5e1;
        font-size: 16px;
        font-weight: 900;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .edit-dots-btn:hover { background: rgba(255, 255, 255, 0.14); color: #fff; }
      .item-del-btn {
        appearance: none;
        width: 32px;
        height: 32px;
        border-radius: 10px;
        background: rgba(239, 68, 68, 0.14);
        border: 1px solid rgba(239, 68, 68, 0.34);
        color: #fca5a5;
        font-size: 13px;
        font-weight: 900;
        line-height: 1;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease, transform 0.1s ease;
      }
      .item-del-btn:hover {
        background: rgba(239, 68, 68, 0.32);
        border-color: rgba(248, 113, 113, 0.65);
        color: #ffffff;
      }
      .item-del-btn:active {
        transform: scale(0.92);
      }

      /* Store Breakdown Sidebar Card */
      .store-sum-list {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .store-sum-row {
        appearance: none;
        width: 100%;
        border: 1px solid rgba(148, 163, 184, 0.15);
        background: rgba(255, 255, 255, 0.035);
        color: #e2e8f0;
        border-radius: 12px;
        padding: 8px 10px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        cursor: pointer;
        font-size: 12.5px;
        font-weight: 800;
      }
      .store-sum-row.active {
        border-color: var(--ht-accent, #38bdf8);
        background: rgba(56, 189, 248, 0.14);
      }
      .store-sum-left {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }

      /* Empty / Loading states */
      .shop-empty {
        text-align: center;
        padding: 26px 16px;
        color: #94a3b8;
        font-size: 13.5px;
        font-weight: 700;
      }

      /* Kids Requests Mode */
      .kid-hero {
        background: linear-gradient(135deg, rgba(236, 72, 153, 0.25), rgba(56, 189, 248, 0.22), rgba(168, 85, 247, 0.22));
        border: 1px solid rgba(244, 114, 182, 0.45);
        border-radius: 22px;
        padding: 18px;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .kid-hero-title {
        font-size: clamp(21px, 3vw, 27px);
        font-weight: 900;
        color: #ffffff;
        margin: 0;
      }
      .kid-hero-sub {
        font-size: 13.5px;
        font-weight: 600;
        color: #fbcfe8;
      }
      .kid-form-grid {
        display: flex;
        flex-direction: column;
        gap: 9px;
      }
      .kid-input-row {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }
      .kid-input {
        flex: 1 1 200px;
        min-width: 0;
        background: rgba(2, 6, 23, 0.55);
        border: 1px solid rgba(244, 114, 182, 0.35);
        border-radius: 13px;
        color: #ffffff;
        font-size: 15px;
        font-weight: 700;
        padding: 10px 13px;
        outline: none;
      }
      .kid-input:focus { border-color: #f472b6; }
      .kid-quick-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
        margin-bottom: 10px;
      }
      .kid-quick-search {
        flex: 1 1 180px;
        max-width: 260px;
        min-width: 0;
        background: rgba(2, 6, 23, 0.50);
        border: 1px solid rgba(244, 114, 182, 0.30);
        border-radius: 999px;
        color: #ffffff;
        font-size: 13px;
        font-weight: 700;
        padding: 7px 13px;
        outline: none;
      }
      .kid-quick-search:focus { border-color: #f472b6; }
      .kid-cat-strip {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
        margin-bottom: 10px;
      }
      .kid-cat-pill {
        appearance: none;
        border: 1px solid rgba(244, 114, 182, 0.28);
        background: rgba(255, 255, 255, 0.05);
        color: #fbcfe8;
        border-radius: 999px;
        padding: 6px 11px;
        font-size: 12px;
        font-weight: 800;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        transition: background 0.14s ease, border-color 0.14s ease, transform 0.1s ease;
      }
      .kid-cat-pill:hover { background: rgba(236, 72, 153, 0.20); color: #ffffff; }
      .kid-cat-pill.active {
        background: linear-gradient(135deg, rgba(236, 72, 153, 0.42), rgba(168, 85, 247, 0.42));
        border-color: rgba(244, 114, 182, 0.75);
        color: #ffffff;
      }
      .kid-cat-count {
        font-size: 10.5px;
        font-weight: 900;
        opacity: 0.85;
        background: rgba(2, 6, 23, 0.35);
        padding: 1px 6px;
        border-radius: 999px;
      }
      .kid-chips-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(156px, 1fr));
        gap: 9px;
      }
      .kid-quick-chip {
        appearance: none;
        border: 1px solid rgba(244, 114, 182, 0.32);
        background: rgba(255, 255, 255, 0.055);
        color: #fdf2f8;
        border-radius: 15px;
        padding: 9px 10px;
        font-size: 13px;
        font-weight: 800;
        cursor: pointer;
        display: flex;
        align-items: center;
        gap: 9px;
        text-align: left;
        min-width: 0;
        position: relative;
        transition: transform 0.1s ease, background 0.15s ease, border-color 0.15s ease;
      }
      .kid-quick-chip:hover:not(:disabled) {
        background: rgba(236, 72, 153, 0.20);
        border-color: rgba(244, 114, 182, 0.60);
      }
      .kid-quick-chip:active:not(:disabled) { transform: scale(0.96); }
      .kid-quick-chip.is-pending {
        border-color: rgba(251, 191, 36, 0.55);
        background: rgba(245, 158, 11, 0.12);
      }
      .kid-quick-chip.is-on-list {
        border-color: rgba(56, 189, 248, 0.52);
        background: rgba(14, 165, 233, 0.12);
      }
      .kid-quick-chip:disabled { cursor: default; opacity: 0.88; }
      .kid-chip-media {
        width: 42px;
        height: 42px;
        border-radius: 11px;
        flex-shrink: 0;
        background: rgba(255, 255, 255, 0.94);
        border: 1px solid rgba(255, 255, 255, 0.22);
        display: flex;
        align-items: center;
        justify-content: center;
        overflow: hidden;
        font-size: 22px;
      }
      .kid-chip-media.is-emoji {
        background: rgba(236, 72, 153, 0.16);
        border-color: rgba(244, 114, 182, 0.30);
      }
      .kid-chip-thumb {
        width: 100%;
        height: 100%;
        object-fit: contain;
        display: block;
        padding: 2px;
        box-sizing: border-box;
      }
      .kid-chip-body {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        flex: 1;
      }
      .kid-chip-label {
        font-size: 12.5px;
        font-weight: 800;
        color: #ffffff;
        line-height: 1.22;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
      }
      .kid-chip-meta {
        display: flex;
        align-items: center;
        gap: 5px;
        flex-wrap: wrap;
        font-size: 10.5px;
        font-weight: 700;
        color: #f9a8d4;
      }
      .kid-chip-brand {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        max-width: 100%;
        opacity: 0.88;
      }
      .kid-chip-badge {
        font-size: 10px;
        font-weight: 900;
        padding: 1px 6px;
        border-radius: 999px;
        white-space: nowrap;
      }
      .kid-chip-badge.pending {
        background: rgba(245, 158, 11, 0.22);
        color: #fde68a;
        border: 1px solid rgba(251, 191, 36, 0.45);
      }
      .kid-chip-badge.on-list {
        background: rgba(56, 189, 248, 0.20);
        color: #bae6fd;
        border: 1px solid rgba(56, 189, 248, 0.45);
      }
      .kid-quick-footer {
        display: flex;
        justify-content: center;
        margin-top: 10px;
      }
      .kid-quick-more {
        appearance: none;
        border: 1px solid rgba(244, 114, 182, 0.36);
        background: rgba(236, 72, 153, 0.14);
        color: #fbcfe8;
        border-radius: 999px;
        padding: 7px 16px;
        font-size: 12.5px;
        font-weight: 800;
        cursor: pointer;
        transition: background 0.14s ease;
      }
      .kid-quick-more:hover { background: rgba(236, 72, 153, 0.28); color: #ffffff; }
      .kid-status-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
        padding: 11px 13px;
        border-radius: 14px;
        background: rgba(255, 255, 255, 0.045);
        border: 1px solid rgba(148, 163, 184, 0.16);
      }
      .kid-status-pill {
        font-size: 11.5px;
        font-weight: 800;
        padding: 4px 10px;
        border-radius: 999px;
        white-space: nowrap;
      }
      .kid-status-pill.pending {
        background: rgba(245, 158, 11, 0.18);
        border: 1px solid rgba(251, 191, 36, 0.45);
        color: #fde68a;
      }
      .kid-status-pill.approved {
        background: rgba(56, 189, 248, 0.18);
        border: 1px solid rgba(56, 189, 248, 0.45);
        color: #bae6fd;
      }
      .kid-status-pill.in_cart {
        background: rgba(16, 185, 129, 0.22);
        border: 1px solid rgba(52, 211, 153, 0.55);
        color: #a7f3d0;
      }

      /* Dietary Claim Pills & Search/Filter Bar */
      .claim-pill {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        font-size: 10.5px;
        font-weight: 800;
        padding: 1.5px 7px;
        border-radius: 999px;
        color: var(--cl-col, #cbd5e1);
        background: var(--cl-bg, rgba(148, 163, 184, 0.14));
        border: 1px solid var(--cl-bd, rgba(148, 163, 184, 0.34));
        white-space: nowrap;
        line-height: 1.35;
      }
      .claim-pill.mini {
        font-size: 9.5px;
        padding: 1px 5.5px;
      }
      .dietary-bar {
        padding: 9px 11px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .dietary-search-wrap {
        display: flex;
        align-items: center;
        gap: 7px;
        padding: 3px 8px 3px 10px;
        border-radius: 11px;
        background: rgba(2, 6, 23, 0.50);
        border: 1px solid rgba(148, 163, 184, 0.24);
      }
      .dietary-search-wrap:focus-within {
        border-color: var(--ht-accent, #38bdf8);
      }
      .dietary-search-input {
        width: 100%;
        min-width: 0;
        border: none;
        background: transparent;
        color: #f8fafc;
        font-size: 13px;
        font-weight: 600;
        padding: 5px 0;
        outline: none;
      }
      .dietary-search-input::placeholder { color: #94a3b8; }
      .dietary-clear-btn {
        appearance: none;
        border: none;
        background: rgba(255, 255, 255, 0.10);
        color: #cbd5e1;
        width: 22px;
        height: 22px;
        border-radius: 999px;
        font-size: 11px;
        font-weight: 900;
        cursor: pointer;
        flex-shrink: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .dietary-claims-strip {
        display: flex;
        align-items: center;
        gap: 6px;
        overflow-x: auto;
        scrollbar-width: none;
        padding-bottom: 2px;
      }
      .dietary-claims-strip::-webkit-scrollbar { display: none; }
      .dietary-filter-chip {
        flex-shrink: 0;
        appearance: none;
        border: 1px solid var(--cl-bd, rgba(148, 163, 184, 0.26));
        background: var(--cl-bg, rgba(15, 23, 42, 0.72));
        color: var(--cl-col, #cbd5e1);
        border-radius: 999px;
        padding: 5px 10px;
        min-height: 30px;
        font-size: 11.5px;
        font-weight: 800;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        white-space: nowrap;
        transition: all 0.13s ease;
      }
      .dietary-filter-chip:hover { filter: brightness(1.16); }
      .dietary-filter-chip.active {
        color: #ffffff;
        background: var(--ht-accent-grad, linear-gradient(135deg, #0ea5e9, #2563eb));
        border-color: var(--ht-accent, #38bdf8);
        box-shadow: 0 3px 10px rgba(14, 165, 233, 0.30);
      }

      /* Topbar count pill, Aisle Action Strip & Cart Trip Controls */
      .btn-count-pill {
        font-size: 11px;
        font-weight: 800;
        padding: 1px 7px;
        border-radius: 999px;
        background: rgba(56, 189, 248, 0.20);
        border: 1px solid rgba(56, 189, 248, 0.42);
        color: #bae6fd;
        font-variant-numeric: tabular-nums;
      }
      .aisle-action-strip {
        padding: 8px 12px;
        border-radius: 15px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px 10px;
        flex-wrap: wrap;
        background: var(--ht-card-bg, linear-gradient(155deg, rgba(18, 26, 46, 0.88), rgba(10, 15, 28, 0.94)));
        border: 1px solid var(--ht-card-border, rgba(148, 163, 184, 0.18));
      }
      .aisle-action-summary {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
        font-size: 12.5px;
        font-weight: 800;
        color: #e2e8f0;
        min-width: 0;
      }
      .aisle-action-filter {
        font-size: 11.5px;
        font-weight: 700;
        color: #7dd3fc;
      }
      .aisle-action-btns {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .cart-actions-bar {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
        padding-top: 2px;
      }
      .cart-complete-prompt {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 10px 11px;
        border-radius: 14px;
        background: linear-gradient(155deg, rgba(16, 185, 129, 0.14), rgba(2, 6, 23, 0.65));
        border: 1px solid rgba(52, 211, 153, 0.45);
      }
      .cart-complete-row {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .cart-trip-input {
        flex: 1 1 190px;
        min-width: 0;
        padding: 8px 11px;
        border-radius: 11px;
        border: 1px solid rgba(52, 211, 153, 0.42);
        background: rgba(2, 6, 23, 0.65);
        color: #f8fafc;
        font-size: 13.5px;
        font-weight: 700;
        outline: none;
      }
      .cart-trip-input:focus {
        border-color: #34d399;
      }
      .cart-history-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
        padding-top: 4px;
        border-top: 1px solid rgba(148, 163, 184, 0.14);
      }
      .cart-history-link {
        appearance: none;
        border: 1px solid rgba(56, 189, 248, 0.30);
        background: rgba(56, 189, 248, 0.10);
        color: #bae6fd;
        border-radius: 999px;
        padding: 4px 11px;
        min-height: 28px;
        font-size: 11.5px;
        font-weight: 800;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        transition: background 0.14s ease, border-color 0.14s ease;
      }
      .cart-history-link:hover {
        background: rgba(56, 189, 248, 0.20);
        border-color: rgba(56, 189, 248, 0.55);
        color: #ffffff;
      }

      /* Mobile <= 680px Phone Polish */
      @media (max-width: 680px) {
        :host { padding: 8px; }
        .shop-topbar { padding: 12px; }
        .shop-actions { width: 100%; }
        .shop-actions .shop-btn { flex: 1 1 auto; padding: 8px 10px; font-size: 12.5px; }
        .aisle-action-strip { padding: 8px 10px; }
        .aisle-action-btns { width: 100%; }
        .aisle-action-btns .shop-btn { flex: 1 1 auto; }
        .cart-actions-bar .shop-btn { flex: 1 1 auto; }
        .cart-trip-input { font-size: 16px; }
        .quick-add-row { flex-wrap: wrap; gap: 7px; }
        .quick-input-wrap { flex: 1 1 200px; }
        .quick-add-actions { margin-left: auto; }
        .quick-qty-stepper { height: 36px; padding: 2px; }
        .quick-qty-stepper .qty-step-btn { width: 28px; height: 28px; }
        .quick-add-actions .shop-btn { min-height: 36px; padding: 7px 12px; }
        .quick-input, .kid-input, .dietary-search-input { font-size: 16px; }
        .shop-ac-list { left: 8px; right: 8px; }
        .shop-item-row { padding: 8px 7px; gap: 6px 8px; flex-wrap: wrap; }
        .shop-item-row.is-checked { flex-wrap: nowrap; }
        .shop-check-hit { width: 34px; height: 34px; }
        .shop-thumb-wrap, .shop-thumb { width: 36px; height: 36px; }
        .shop-item-row:not(.is-checked) .shop-item-mid { flex: 1 1 calc(100% - 92px); min-width: 0; }
        .shop-item-row:not(.is-checked) .shop-item-right {
          width: 100%;
          padding-left: 42px;
          justify-content: space-between;
          flex-wrap: wrap;
          gap: 6px;
        }
        .shop-item-row:not(.is-checked) .price-col {
          align-items: flex-start;
          margin-right: auto;
          min-width: 0;
        }
        .shop-item-row:not(.is-checked) .best-badge {
          max-width: 100%;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .shop-item-row:not(.is-checked) .edit-dots-btn {
          width: 32px;
          height: 32px;
          margin-left: auto;
          flex-shrink: 0;
        }
        .shop-item-row:not(.is-checked) .item-del-btn {
          width: 32px;
          height: 32px;
          flex-shrink: 0;
        }
        .kid-quick-search { max-width: 100%; width: 100%; }
        .kid-chips-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
        .kid-quick-chip { padding: 8px; gap: 7px; }
        .kid-chip-media { width: 36px; height: 36px; font-size: 19px; }
      }
    `;
  }

  _getModalExtraCss() {
    return `
      .sm-form { display: flex; flex-direction: column; gap: 11px; }
      .sm-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px; }
      .sm-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .sm-lbl { font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; }
      .sm-input, .sm-select {
        width: 100%; min-width: 0; padding: 9px 11px; border-radius: 11px;
        border: 1px solid rgba(148, 163, 184, 0.28); background: rgba(2, 6, 23, 0.62);
        color: #f8fafc; font-size: 14px; font-weight: 600; outline: none; font-family: inherit;
      }
      .sm-input:focus, .sm-select:focus { border-color: var(--ht-accent, #38bdf8); }
      .sm-chips { display: flex; flex-wrap: wrap; gap: 6px; }
      .sm-chip {
        appearance: none; border: 1px solid rgba(148, 163, 184, 0.26);
        background: rgba(255, 255, 255, 0.05); color: #cbd5e1;
        border-radius: 999px; padding: 6px 11px; font-size: 12px; font-weight: 800;
        cursor: pointer; display: inline-flex; align-items: center; gap: 5px;
      }
      .sm-chip.on {
        background: rgba(56, 189, 248, 0.22);
        border-color: var(--chip-col, #38bdf8);
        color: #ffffff;
      }
      .sm-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
      .sm-btn {
        appearance: none; border: 1px solid rgba(148, 163, 184, 0.28);
        background: rgba(255, 255, 255, 0.08); color: #f8fafc;
        border-radius: 11px; padding: 9px 13px; font-size: 13px; font-weight: 800;
        cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      }
      .sm-btn.primary {
        background: var(--ht-accent-grad, linear-gradient(135deg, #0ea5e9, #2563eb));
        border-color: var(--ht-accent, #38bdf8); color: #ffffff;
      }
      .sm-btn.success {
        background: linear-gradient(135deg, #059669, #10b981);
        border-color: rgba(110, 231, 183, 0.65); color: #ffffff;
      }
      .sm-btn.danger {
        background: rgba(220, 38, 38, 0.28);
        border-color: rgba(248, 113, 113, 0.58); color: #fecaca;
      }
      .sm-btn.danger.armed {
        background: linear-gradient(135deg, #dc2626, #b91c1c);
        border-color: #fca5a5; color: #ffffff;
        box-shadow: 0 0 0 2px rgba(248, 113, 113, 0.35);
      }
      .sm-btn.subtle {
        background: rgba(255, 255, 255, 0.05);
        border-color: rgba(148, 163, 184, 0.24); color: #cbd5e1;
      }
      .sm-btn:disabled { opacity: 0.55; cursor: not-allowed; }
      .sm-actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding-top: 4px; }
      .scan-upc-bar { display: flex; align-items: center; gap: 8px; }
      .scan-upc-err {
        font-size: 12px; font-weight: 700; color: #fde68a;
        background: rgba(245, 158, 11, 0.14); border: 1px solid rgba(251, 191, 36, 0.36);
        border-radius: 10px; padding: 7px 10px;
      }
      .scan-upc-card {
        display: flex; align-items: flex-start; gap: 11px; padding: 10px;
        border-radius: 12px; background: rgba(14, 165, 233, 0.10);
        border: 1px solid rgba(56, 189, 248, 0.36);
      }
      .scan-upc-thumb {
        width: 56px; height: 56px; border-radius: 10px; object-fit: cover; flex-shrink: 0;
        background: rgba(255, 255, 255, 0.06);
      }
      .scan-upc-emoji {
        width: 56px; height: 56px; border-radius: 10px; flex-shrink: 0;
        background: rgba(255, 255, 255, 0.07); border: 1px solid rgba(148, 163, 184, 0.22);
        display: flex; align-items: center; justify-content: center; font-size: 24px;
      }
      .sm-card {
        background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(148, 163, 184, 0.16);
        border-radius: 14px; padding: 10px 11px; display: flex; flex-direction: column; gap: 8px;
      }
      .sm-scan-preview {
        display: flex; align-items: center; gap: 12px; padding: 8px 10px;
        border-radius: 13px; background: rgba(2, 6, 23, 0.48); border: 1px solid rgba(148, 163, 184, 0.18);
      }
      .sm-scan-img { width: 64px; height: 64px; border-radius: 11px; object-fit: cover; flex-shrink: 0; }
      .sm-toggle-row {
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
        padding: 10px 12px; border-radius: 13px; background: rgba(255, 255, 255, 0.04);
        border: 1px solid rgba(148, 163, 184, 0.16);
      }
      .sm-store-price-row {
        display: grid; grid-template-columns: minmax(0, 1fr) 110px auto; gap: 8px; align-items: center;
      }
      .sm-checklist-item {
        display: flex; flex-direction: column; gap: 8px; padding: 10px;
        border-radius: 13px; background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(148, 163, 184, 0.18);
      }
      .sm-checklist-top { display: flex; align-items: center; gap: 8px; }
      .sm-chk { width: 19px; height: 19px; accent-color: #38bdf8; cursor: pointer; flex-shrink: 0; }

      .sm-tabs {
        display: flex; align-items: center; gap: 6px; padding: 4px; border-radius: 14px;
        background: rgba(2, 6, 23, 0.56); border: 1px solid rgba(148, 163, 184, 0.18);
        overflow-x: auto; scrollbar-width: none; flex-shrink: 0;
      }
      .sm-tabs::-webkit-scrollbar { display: none; }
      .sm-tab {
        flex: 1 1 auto; appearance: none; border: 1px solid transparent; background: transparent;
        color: #94a3b8; border-radius: 10px; padding: 8px 11px; min-height: 36px;
        font-size: 12.5px; font-weight: 800; cursor: pointer; white-space: nowrap;
        display: inline-flex; align-items: center; justify-content: center; gap: 5px;
        transition: all 0.14s ease;
      }
      .sm-tab:hover { color: #f8fafc; background: rgba(255, 255, 255, 0.05); }
      .sm-tab.active {
        background: var(--ht-accent-grad, linear-gradient(135deg, #0ea5e9, #2563eb));
        border-color: var(--ht-accent, #38bdf8); color: #ffffff;
        box-shadow: 0 3px 12px rgba(14, 165, 233, 0.28);
      }
      .sm-textarea {
        width: 100%; min-width: 0; min-height: 104px; resize: vertical;
        padding: 9px 11px; border-radius: 11px; border: 1px solid rgba(148, 163, 184, 0.28);
        background: rgba(2, 6, 23, 0.62); color: #f8fafc;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 12px; line-height: 1.45; outline: none;
      }
      .sm-textarea:focus { border-color: var(--ht-accent, #38bdf8); }
      .sm-pill-ok {
        display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px;
        border-radius: 999px; font-size: 11px; font-weight: 800;
        background: rgba(16, 185, 129, 0.18); border: 1px solid rgba(52, 211, 153, 0.48); color: #6ee7b7;
        white-space: nowrap;
      }
      .sm-pill-warn {
        display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px;
        border-radius: 999px; font-size: 11px; font-weight: 800;
        background: rgba(245, 158, 11, 0.18); border: 1px solid rgba(251, 191, 36, 0.45); color: #fde68a;
        white-space: nowrap;
      }
      .sm-link-btn { text-decoration: none; }

      /* Meal Calendar */
      .cal-toolbar {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        padding: 9px 11px; border-radius: 14px;
        background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(148, 163, 184, 0.16);
      }
      .cal-days-grid {
        display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 9px;
      }
      .cal-day-card {
        display: flex; flex-direction: column; gap: 7px; padding: 10px 11px;
        border-radius: 14px; background: rgba(255, 255, 255, 0.035);
        border: 1px solid rgba(148, 163, 184, 0.16); min-width: 0;
      }
      .cal-day-card.is-today {
        border-color: var(--ht-accent, #38bdf8);
        background: linear-gradient(155deg, rgba(14, 165, 233, 0.14), rgba(15, 23, 42, 0.55));
        box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.25) inset;
      }
      .cal-day-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
      .cal-day-title { font-weight: 900; font-size: 13px; color: #f8fafc; display: flex; align-items: center; gap: 6px; }
      .cal-today-tag {
        font-size: 10px; font-weight: 900; padding: 2px 7px; border-radius: 999px;
        background: rgba(56, 189, 248, 0.22); border: 1px solid rgba(56, 189, 248, 0.5); color: #bae6fd;
      }
      .cal-entry-row {
        display: flex; align-items: center; gap: 8px; padding: 6px 8px;
        border-radius: 11px; background: rgba(2, 6, 23, 0.42); border: 1px solid rgba(148, 163, 184, 0.14);
        min-width: 0;
      }
      .cal-slot-pill {
        flex-shrink: 0; font-size: 10.5px; font-weight: 800; padding: 2px 7px;
        border-radius: 999px; background: var(--slot-bg); border: 1px solid var(--slot-bd); color: var(--slot-col);
        white-space: nowrap;
      }
      .cal-entry-thumb { width: 32px; height: 32px; border-radius: 8px; object-fit: cover; flex-shrink: 0; }
      .cal-entry-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
      .cal-entry-title {
        font-size: 12.5px; font-weight: 800; color: #f8fafc; overflow-wrap: anywhere;
      }
      .cal-entry-title.clickable { color: #7dd3fc; cursor: pointer; text-decoration: underline dotted rgba(125, 211, 252, 0.5); }
      .cal-entry-del {
        appearance: none; border: none; background: rgba(255, 255, 255, 0.06); color: #94a3b8;
        width: 24px; height: 24px; border-radius: 7px; cursor: pointer; flex-shrink: 0; font-size: 11px; font-weight: 900;
      }
      .cal-entry-del:hover { background: rgba(239, 68, 68, 0.26); color: #fecaca; }
      .cal-inline-plan {
        display: flex; flex-direction: column; gap: 7px; padding: 8px;
        border-radius: 11px; background: rgba(15, 23, 42, 0.78); border: 1px solid rgba(56, 189, 248, 0.35);
      }

      /* Mealie Recipes */
      .rec-grid {
        display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 10px;
      }
      .rec-card {
        appearance: none; text-align: left; width: 100%; padding: 0; overflow: hidden;
        border-radius: 15px; background: rgba(255, 255, 255, 0.04);
        border: 1px solid rgba(148, 163, 184, 0.18); color: #f8fafc; cursor: pointer;
        display: flex; flex-direction: column; transition: transform 0.12s ease, border-color 0.14s ease;
      }
      .rec-card:hover { border-color: var(--ht-accent, #38bdf8); transform: translateY(-1px); }
      .rec-thumb-box {
        width: 100%; height: 112px; background: linear-gradient(135deg, rgba(30, 41, 59, 0.9), rgba(15, 23, 42, 0.95));
        display: flex; align-items: center; justify-content: center; overflow: hidden; position: relative;
      }
      .rec-thumb-img { width: 100%; height: 100%; object-fit: cover; display: block; }
      .rec-card-body { padding: 9px 10px; display: flex; flex-direction: column; gap: 5px; }
      .rec-card-title { font-size: 13.5px; font-weight: 800; color: #ffffff; line-height: 1.25; }
      .rec-meta-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11px; color: #94a3b8; font-weight: 700; }
      .rec-tag {
        font-size: 10px; font-weight: 800; padding: 2px 6px; border-radius: 999px;
        background: rgba(56, 189, 248, 0.14); border: 1px solid rgba(56, 189, 248, 0.3); color: #bae6fd;
      }
      .rec-detail-hero {
        display: flex; gap: 12px; align-items: flex-start; padding: 10px;
        border-radius: 14px; background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(148, 163, 184, 0.18);
      }
      .rec-detail-img { width: 88px; height: 88px; border-radius: 12px; object-fit: cover; flex-shrink: 0; }
      .rec-scale-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

      /* Edit Nutrition / Claims / Allergens */
      .ed-collapse-head {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        cursor: pointer; user-select: none;
      }
      .ed-collapse-head .ed-chev { font-size: 11px; color: #94a3b8; transition: transform 0.15s ease; }
      .ed-collapse-head.collapsed .ed-chev { transform: rotate(-90deg); }
      .allergen-pill {
        display: inline-flex; align-items: center; gap: 5px;
        padding: 3px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 800;
        background: rgba(245, 158, 11, 0.18); border: 1px solid rgba(251, 191, 36, 0.50); color: #fde68a;
      }
      .allergen-pill button {
        appearance: none; border: none; background: transparent; color: #fde68a;
        cursor: pointer; font-size: 11px; font-weight: 900; padding: 0 2px; line-height: 1;
      }
      .sm-claim-pill {
        display: inline-flex; align-items: center; gap: 3px;
        padding: 1.5px 6px; border-radius: 999px; font-size: 10px; font-weight: 800;
        color: var(--cl-col, #cbd5e1); background: var(--cl-bg, rgba(148, 163, 184, 0.14));
        border: 1px solid var(--cl-bd, rgba(148, 163, 184, 0.34)); white-space: nowrap;
      }
      .sm-dept-tag {
        display: inline-block; font-size: 10px; font-weight: 700; color: #bae6fd;
        background: rgba(14, 165, 233, 0.14); border: 1px solid rgba(56, 189, 248, 0.28);
        padding: 1px 6px; border-radius: 6px; max-width: 190px; overflow: hidden;
        text-overflow: ellipsis; white-space: nowrap;
      }
      .sm-btn.walmart {
        background: linear-gradient(135deg, #0071ce, #0053a0);
        border-color: rgba(56, 189, 248, 0.72); color: #ffffff;
        box-shadow: 0 4px 14px rgba(0, 113, 206, 0.34);
      }
      .sm-btn.walmart.disabled {
        opacity: 0.5;
      }
      .wm-cart-banner {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        padding: 10px 12px; border-radius: 13px;
        background: linear-gradient(145deg, rgba(0, 113, 206, 0.24), rgba(14, 165, 233, 0.12));
        border: 1px solid rgba(56, 189, 248, 0.42); color: #e0f2fe;
      }
      .wm-stepper {
        display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0;
        background: rgba(2, 6, 23, 0.56); border: 1px solid rgba(148, 163, 184, 0.24);
        border-radius: 10px; padding: 2px;
      }
      .wm-step-btn {
        appearance: none; border: none; background: rgba(255, 255, 255, 0.08);
        color: #f8fafc; width: 26px; height: 26px; border-radius: 7px;
        font-size: 14px; font-weight: 900; cursor: pointer;
        display: inline-flex; align-items: center; justify-content: center;
      }
      .wm-step-btn:hover { background: rgba(56, 189, 248, 0.25); }
      .wm-step-val {
        min-width: 24px; text-align: center; font-size: 12.5px; font-weight: 800;
        font-variant-numeric: tabular-nums; color: #f8fafc;
      }
      .wm-thumb {
        width: 34px; height: 34px; border-radius: 8px; object-fit: cover; flex-shrink: 0;
        background: rgba(255, 255, 255, 0.06);
      }
      .ed-wm-link {
        font-size: 11px; font-weight: 800; color: #7dd3fc; text-decoration: none;
        display: inline-flex; align-items: center; gap: 3px;
      }
      .ed-wm-link:hover { text-decoration: underline; }

      /* Walmart Importer */
      .imp-sync-actions {
        display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      }
      .wm-bm-pill {
        appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
        padding: 9px 14px; border-radius: 999px; cursor: grab; text-decoration: none;
        background: linear-gradient(135deg, #0071ce, #0ea5e9);
        border: 1px solid rgba(125, 211, 252, 0.78); color: #ffffff;
        font-size: 13px; font-weight: 900; letter-spacing: 0.01em;
        box-shadow: 0 4px 16px rgba(0, 113, 206, 0.42);
        transition: transform 0.12s ease, box-shadow 0.14s ease;
        user-select: none;
      }
      .wm-bm-pill:hover {
        transform: translateY(-1px);
        box-shadow: 0 6px 20px rgba(14, 165, 233, 0.52);
      }
      .wm-bm-pill:active { cursor: grabbing; transform: scale(0.98); }
      .imp-portals-wrap {
        display: flex; flex-direction: column; gap: 6px;
      }
      .imp-portals-lbl {
        font-size: 11px; font-weight: 800; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.04em;
      }
      .imp-portals-row {
        display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
      }
      .imp-portal-chip {
        appearance: none; display: inline-flex; align-items: center; gap: 6px;
        padding: 5px 10px; border-radius: 999px; text-decoration: none;
        background: rgba(255, 255, 255, 0.06); border: 1px solid rgba(148, 163, 184, 0.25);
        color: #e2e8f0; font-size: 11.5px; font-weight: 800; white-space: nowrap;
        transition: background 0.14s ease, border-color 0.14s ease, transform 0.1s ease;
      }
      .imp-portal-chip:hover {
        background: rgba(56, 189, 248, 0.16); border-color: rgba(56, 189, 248, 0.55);
        color: #ffffff; transform: translateY(-1px);
      }
      .imp-portal-dot {
        width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0;
      }
      .imp-steps-list {
        margin: 0; padding-left: 18px; font-size: 12px; color: #cbd5e1;
        display: flex; flex-direction: column; gap: 5px; line-height: 1.45;
      }
      .imp-steps-list kbd {
        display: inline-block; padding: 1px 5px; border-radius: 5px;
        background: rgba(15, 23, 42, 0.85); border: 1px solid rgba(148, 163, 184, 0.35);
        color: #f8fafc; font-size: 11px; font-weight: 800; font-family: inherit;
      }
      .imp-adv-details {
        border-top: 1px solid rgba(148, 163, 184, 0.16); padding-top: 8px; margin-top: 2px;
      }
      .imp-summary {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        padding: 9px 11px; border-radius: 12px;
        background: rgba(16, 185, 129, 0.14); border: 1px solid rgba(52, 211, 153, 0.42);
        color: #d1fae5; font-size: 12.5px; font-weight: 800;
      }
      .imp-summary-sub {
        width: 100%; font-size: 11.5px; font-weight: 700; color: #a7f3d0;
        display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      }
      .imp-price-chg-pill {
        display: inline-flex; align-items: center; gap: 4px; padding: 2px 9px;
        border-radius: 999px; font-size: 11.5px; font-weight: 900;
        background: rgba(245, 158, 11, 0.24); border: 1px solid rgba(251, 191, 36, 0.65);
        color: #fde68a; white-space: nowrap;
      }
      .imp-table-wrap {
        max-height: 280px; overflow: auto; -webkit-overflow-scrolling: touch;
        border-radius: 12px; border: 1px solid rgba(148, 163, 184, 0.2); background: rgba(2, 6, 23, 0.55);
      }
      .imp-table { width: 100%; border-collapse: collapse; font-size: 12px; }
      .imp-table th {
        position: sticky; top: 0; background: rgba(15, 23, 42, 0.96); color: #94a3b8;
        text-align: left; padding: 7px 9px; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.04em;
        border-bottom: 1px solid rgba(148, 163, 184, 0.2); z-index: 2;
      }
      .imp-table td {
        padding: 6px 9px; border-bottom: 1px solid rgba(148, 163, 184, 0.1); color: #e2e8f0; vertical-align: middle;
      }
      .imp-row-changed td { background: rgba(245, 158, 11, 0.06); }
      .imp-price-diff-cell {
        display: flex; flex-direction: column; align-items: flex-start; gap: 3px;
        font-variant-numeric: tabular-nums;
      }
      .imp-price-arrow {
        display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; white-space: nowrap;
      }
      .imp-price-prev { color: #94a3b8; text-decoration: line-through; font-weight: 700; }
      .imp-price-cur { color: #f8fafc; font-weight: 900; }
      .imp-delta-pill {
        display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 999px;
        font-size: 10.5px; font-weight: 900; white-space: nowrap;
      }
      .imp-delta-pill.drop {
        background: rgba(16, 185, 129, 0.22); border: 1px solid rgba(52, 211, 153, 0.55); color: #6ee7b7;
      }
      .imp-delta-pill.rise {
        background: rgba(239, 68, 68, 0.22); border: 1px solid rgba(248, 113, 113, 0.55); color: #fca5a5;
      }
      .imp-code-pre {
        margin: 8px 0 0; padding: 9px; border-radius: 10px; background: rgba(2, 6, 23, 0.78);
        border: 1px solid rgba(148, 163, 184, 0.2); color: #cbd5e1;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11px; max-height: 160px; overflow: auto; white-space: pre-wrap; word-break: break-word;
      }

      .ed-qty-wrap {
        display: flex; align-items: center; gap: 6px; min-width: 0;
      }
      .ed-qty-btn {
        appearance: none; border: 1px solid rgba(148, 163, 184, 0.28);
        background: rgba(255, 255, 255, 0.08); color: #f8fafc;
        width: 38px; height: 38px; border-radius: 11px; flex-shrink: 0;
        font-size: 16px; font-weight: 900; cursor: pointer;
        display: inline-flex; align-items: center; justify-content: center;
        transition: background 0.12s ease, transform 0.1s ease, opacity 0.12s ease;
      }
      .ed-qty-btn:hover:not(:disabled) {
        background: rgba(56, 189, 248, 0.24); border-color: rgba(56, 189, 248, 0.5);
      }
      .ed-qty-btn:active:not(:disabled) { transform: scale(0.93); }
      .ed-qty-btn:disabled { opacity: 0.36; cursor: default; }
      .ed-qty-input { text-align: center; flex: 1 1 auto; min-width: 0; }

      /* Starter Baskets & Trip History Modal */
      .bsk-emoji-strip {
        display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
      }
      .bsk-emoji-btn {
        appearance: none; width: 36px; height: 36px; border-radius: 10px;
        border: 1px solid rgba(148, 163, 184, 0.25); background: rgba(255, 255, 255, 0.05);
        font-size: 18px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
        transition: all 0.12s ease;
      }
      .bsk-emoji-btn:hover { background: rgba(56, 189, 248, 0.16); }
      .bsk-emoji-btn.active {
        background: rgba(56, 189, 248, 0.24);
        border-color: var(--ht-accent, #38bdf8);
        box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.45);
        transform: scale(1.06);
      }
      .bsk-source-strip {
        display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px;
      }
      .bsk-source-btn {
        appearance: none; border: 1px solid rgba(148, 163, 184, 0.25);
        background: rgba(255, 255, 255, 0.04); color: #cbd5e1;
        border-radius: 11px; padding: 8px 9px; font-size: 12px; font-weight: 800;
        cursor: pointer; text-align: center; transition: all 0.13s ease;
      }
      .bsk-source-btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.1); color: #fff; }
      .bsk-source-btn.active {
        background: var(--ht-accent-grad, linear-gradient(135deg, #0ea5e9, #2563eb));
        border-color: var(--ht-accent, #38bdf8); color: #ffffff;
      }
      .bsk-source-btn:disabled { opacity: 0.42; cursor: not-allowed; }
      .bsk-store-override {
        display: flex; align-items: center; gap: 8px; padding: 8px 11px;
        border-radius: 12px; background: rgba(14, 165, 233, 0.12);
        border: 1px solid rgba(56, 189, 248, 0.34); color: #e0f2fe;
        font-size: 12.5px; font-weight: 700; cursor: pointer;
      }
      .bsk-card, .trip-card {
        display: flex; flex-direction: column; gap: 9px; padding: 11px 12px;
        border-radius: 15px; background: rgba(255, 255, 255, 0.04);
        border: 1px solid rgba(148, 163, 184, 0.18);
      }
      .bsk-head, .trip-head {
        display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
        cursor: pointer; user-select: none;
      }
      .bsk-head-left, .trip-head-left {
        display: flex; align-items: flex-start; gap: 9px; min-width: 0; flex: 1;
      }
      .bsk-emoji-badge {
        width: 38px; height: 38px; border-radius: 11px; flex-shrink: 0;
        background: rgba(255, 255, 255, 0.07); border: 1px solid rgba(148, 163, 184, 0.2);
        display: flex; align-items: center; justify-content: center; font-size: 20px;
      }
      .bsk-title-col, .trip-title-col {
        display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1;
      }
      .bsk-title-row, .trip-title-row {
        display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
      }
      .bsk-name, .trip-name {
        font-size: 14.5px; font-weight: 900; color: #ffffff; overflow-wrap: anywhere;
      }
      .bsk-meta-row, .trip-meta-row {
        display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
        font-size: 11.5px; color: #94a3b8; font-weight: 700;
      }
      .bsk-items-list, .trip-receipt {
        display: flex; flex-direction: column; gap: 5px;
        padding: 8px 9px; border-radius: 12px;
        background: rgba(2, 6, 23, 0.50); border: 1px solid rgba(148, 163, 184, 0.14);
      }
      .bsk-item-row, .trip-receipt-row {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 4px 2px; border-bottom: 1px solid rgba(148, 163, 184, 0.10);
        font-size: 12.5px;
      }
      .bsk-item-row:last-child, .trip-receipt-row:last-child { border-bottom: none; }
      .bsk-item-rm {
        appearance: none; border: none; background: rgba(255, 255, 255, 0.06);
        color: #94a3b8; width: 22px; height: 22px; border-radius: 7px;
        cursor: pointer; font-size: 11px; font-weight: 900; flex-shrink: 0;
      }
      .bsk-item-rm:hover { background: rgba(239, 68, 68, 0.26); color: #fecaca; }
      .bsk-card-actions, .trip-card-actions {
        display: flex; align-items: center; justify-content: space-between; gap: 7px; flex-wrap: wrap;
      }
      .trip-summary-strip {
        display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px;
      }
      .trip-kpi {
        display: flex; flex-direction: column; gap: 2px; padding: 9px 11px;
        border-radius: 13px; background: rgba(255, 255, 255, 0.045);
        border: 1px solid rgba(148, 163, 184, 0.18);
      }
      .trip-kpi-lbl {
        font-size: 10.5px; font-weight: 800; text-transform: uppercase;
        letter-spacing: 0.04em; color: #94a3b8;
      }
      .trip-kpi-val {
        font-size: 16px; font-weight: 900; color: #ffffff;
        font-variant-numeric: tabular-nums;
      }
      .trip-total-pill {
        font-size: 13px; font-weight: 900; padding: 3px 10px; border-radius: 999px;
        background: rgba(16, 185, 129, 0.20); border: 1px solid rgba(52, 211, 153, 0.48);
        color: #a7f3d0; font-variant-numeric: tabular-nums; white-space: nowrap;
      }

      /* Interactive Product Catalog Modal (shop-catalog) */
      .sh-shop-panel {
        background: rgba(15, 23, 42, 0.72);
        border: 1px solid rgba(148, 163, 184, 0.20);
        border-radius: 16px;
        min-width: 0;
      }
      .shop-btn {
        appearance: none; border: 1px solid rgba(148, 163, 184, 0.26);
        background: rgba(255, 255, 255, 0.07); color: #f8fafc;
        border-radius: 11px; padding: 7px 12px; min-height: 34px;
        font-size: 12px; font-weight: 800; cursor: pointer;
        display: inline-flex; align-items: center; justify-content: center; gap: 5px;
        white-space: nowrap; transition: all 0.13s ease;
      }
      .shop-btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.14); }
      .shop-btn:disabled { opacity: 0.5; cursor: not-allowed; }
      .shop-btn.primary {
        background: var(--ht-accent-grad, linear-gradient(135deg, #0ea5e9, #2563eb));
        border-color: var(--ht-accent, #38bdf8); color: #ffffff;
      }
      .shop-btn.success {
        background: linear-gradient(135deg, #059669, #10b981);
        border-color: rgba(110, 231, 183, 0.65); color: #ffffff;
      }
      .shop-btn.sm { padding: 5px 10px; min-height: 32px; font-size: 12px; border-radius: 10px; }
      .dietary-clear-btn {
        appearance: none; border: none; background: rgba(255, 255, 255, 0.10);
        color: #cbd5e1; width: 22px; height: 22px; border-radius: 999px;
        font-size: 11px; font-weight: 900; cursor: pointer; flex-shrink: 0;
        display: inline-flex; align-items: center; justify-content: center;
      }
      .dietary-clear-btn:hover { background: rgba(255, 255, 255, 0.20); color: #ffffff; }
      .store-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; display: inline-block; }
      .pill-sub { font-size: 10.5px; opacity: 0.85; font-variant-numeric: tabular-nums; }
      .store-chip {
        display: inline-flex; align-items: center; gap: 4px; font-size: 10.5px; font-weight: 800;
        padding: 1.5px 7px; border-radius: 999px; background: rgba(15, 23, 42, 0.78);
        border: 1px solid rgba(148, 163, 184, 0.28); color: #e2e8f0;
      }
      .claim-pill {
        display: inline-flex; align-items: center; gap: 3px; font-size: 10px; font-weight: 800;
        padding: 1px 6px; border-radius: 999px;
        color: var(--cl-col, #cbd5e1); background: var(--cl-bg, rgba(148, 163, 184, 0.14));
        border: 1px solid var(--cl-bd, rgba(148, 163, 184, 0.34)); white-space: nowrap;
      }
      .price-badge {
        font-size: 11px; font-weight: 800; padding: 1.5px 7px; border-radius: 999px;
        font-variant-numeric: tabular-nums; white-space: nowrap;
      }
      .price-badge.exact {
        background: rgba(16, 185, 129, 0.16); border: 1px solid rgba(52, 211, 153, 0.42); color: #a7f3d0;
      }
      .price-badge.est {
        background: rgba(245, 158, 11, 0.15); border: 1px solid rgba(251, 191, 36, 0.36); color: #fde68a;
      }
      .best-badge {
        font-size: 10.5px; font-weight: 800; color: #6ee7b7; white-space: nowrap;
      }
      .shop-item-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
      .shop-item-name { font-size: 13.5px; font-weight: 800; color: #f8fafc; line-height: 1.25; overflow-wrap: anywhere; }
      .shop-brand-pill {
        font-size: 10.5px; font-weight: 700; color: #cbd5e1;
        background: rgba(255, 255, 255, 0.08); padding: 1px 7px; border-radius: 999px;
      }
      .shop-item-meta { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; font-size: 11px; color: #94a3b8; }
      .shop-qty-pill {
        font-size: 10.5px; font-weight: 800; padding: 1px 6px; border-radius: 999px;
        background: rgba(56, 189, 248, 0.16); border: 1px solid rgba(56, 189, 248, 0.34); color: #bae6fd;
      }
      .qty-stepper {
        display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0;
        background: rgba(2, 6, 23, 0.62); border: 1px solid rgba(148, 163, 184, 0.24);
        border-radius: 10px; padding: 2px;
      }
      .qty-step-btn {
        appearance: none; border: none; background: rgba(255, 255, 255, 0.09); color: #f8fafc;
        width: 26px; height: 26px; border-radius: 7px; font-size: 15px; font-weight: 900;
        cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
      }
      .qty-step-btn:hover:not(:disabled) { background: rgba(56, 189, 248, 0.26); }
      .qty-step-btn:disabled { opacity: 0.35; cursor: default; }
      .qty-step-val {
        min-width: 22px; text-align: center; font-size: 12.5px; font-weight: 900;
        color: #ffffff; font-variant-numeric: tabular-nums;
      }

      .cat-page { display: flex; flex-direction: column; gap: 11px; min-width: 0; }
      .cat-cmd-card { padding: 11px 13px; display: flex; flex-direction: column; gap: 9px; min-width: 0; }
      .cat-cmd-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
      .cat-search-wrap {
        flex: 1 1 250px; min-width: 0; display: flex; align-items: center; gap: 7px;
        padding: 3px 9px 3px 12px; border-radius: 13px;
        background: rgba(2, 6, 23, 0.68); border: 1px solid rgba(148, 163, 184, 0.30);
        transition: border-color 0.14s ease, box-shadow 0.14s ease;
      }
      .cat-search-wrap:focus-within {
        border-color: var(--ht-accent, #38bdf8);
        box-shadow: 0 0 0 2px var(--ht-accent-glow, rgba(56, 189, 248, 0.24));
      }
      .cat-search-input {
        width: 100%; min-width: 0; border: none; background: transparent;
        color: #f8fafc; font-size: 14.5px; font-weight: 600; padding: 6px 0; outline: none; font-family: inherit;
      }
      .cat-search-input::placeholder { color: #94a3b8; }
      .cat-cmd-controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; flex-shrink: 0; }
      .cat-seg-toggle {
        display: inline-flex; align-items: center; padding: 3px; border-radius: 11px;
        background: rgba(2, 6, 23, 0.62); border: 1px solid rgba(148, 163, 184, 0.24); gap: 2px;
      }
      .cat-seg-btn {
        appearance: none; border: 1px solid transparent; background: transparent; color: #94a3b8;
        border-radius: 8px; padding: 5px 9px; min-height: 28px; font-size: 11.5px; font-weight: 800;
        cursor: pointer; display: inline-flex; align-items: center; gap: 4px; white-space: nowrap;
      }
      .cat-seg-btn:hover { color: #f8fafc; }
      .cat-seg-btn.active {
        background: rgba(56, 189, 248, 0.22); border-color: rgba(56, 189, 248, 0.50); color: #ffffff;
      }
      .cat-sort-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
      .cat-sort-strip {
        display: flex; align-items: center; gap: 6px; overflow-x: auto; scrollbar-width: none;
        max-width: 100%; padding-bottom: 1px;
      }
      .cat-sort-strip::-webkit-scrollbar { display: none; }
      .cat-sort-pill {
        flex-shrink: 0; appearance: none; border: 1px solid rgba(148, 163, 184, 0.24);
        background: rgba(15, 23, 42, 0.72); color: #cbd5e1; border-radius: 999px;
        padding: 4px 10px; min-height: 29px; font-size: 11.5px; font-weight: 800;
        cursor: pointer; display: inline-flex; align-items: center; gap: 5px; white-space: nowrap;
      }
      .cat-sort-pill:hover { background: rgba(30, 41, 59, 0.94); color: #ffffff; }
      .cat-sort-pill.active {
        background: var(--ht-accent-grad, linear-gradient(135deg, #0ea5e9, #2563eb));
        border-color: var(--ht-accent, #38bdf8); color: #ffffff;
      }
      .cat-active-chips { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .cat-active-chip {
        appearance: none; border: 1px solid rgba(56, 189, 248, 0.45);
        background: rgba(56, 189, 248, 0.16); color: #e0f2fe; border-radius: 999px;
        padding: 3px 9px; font-size: 11px; font-weight: 800; cursor: pointer;
        display: inline-flex; align-items: center; gap: 5px;
      }
      .cat-active-chip:hover { background: rgba(56, 189, 248, 0.28); color: #ffffff; }
      .cat-active-chip.reset {
        background: rgba(239, 68, 68, 0.16); border-color: rgba(248, 113, 113, 0.45); color: #fecaca;
      }
      .cat-bulk-bar {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        padding: 8px 11px; border-radius: 13px;
        background: linear-gradient(135deg, rgba(14, 165, 233, 0.22), rgba(37, 99, 235, 0.16));
        border: 1px solid rgba(56, 189, 248, 0.50);
      }
      .cat-mobile-strips { display: none; flex-direction: column; gap: 6px; min-width: 0; }
      .cat-hstrip {
        display: flex; align-items: center; gap: 6px; overflow-x: auto; scrollbar-width: none;
        padding: 2px 1px; max-width: 100%;
      }
      .cat-hstrip::-webkit-scrollbar { display: none; }
      .cat-mobile-filter-btn { display: none; }

      .cat-workspace {
        display: grid; grid-template-columns: 248px minmax(0, 1fr); gap: 12px; align-items: start; min-width: 0;
      }
      .cat-sidebar { display: flex; flex-direction: column; gap: 9px; min-width: 0; }
      .cat-facet-card { padding: 11px 12px; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
      .cat-facet-sec { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
      .cat-facet-sec + .cat-facet-sec { padding-top: 9px; border-top: 1px solid rgba(148, 163, 184, 0.14); }
      .cat-facet-title {
        display: flex; align-items: center; justify-content: space-between; gap: 6px;
        font-size: 10.5px; font-weight: 900; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8;
      }
      .cat-facet-list { display: flex; flex-direction: column; gap: 3px; }
      .cat-facet-row {
        appearance: none; width: 100%; border: 1px solid transparent;
        background: rgba(255, 255, 255, 0.03); color: #cbd5e1; border-radius: 9px;
        padding: 6px 8px; font-size: 12px; font-weight: 700; cursor: pointer;
        display: flex; align-items: center; justify-content: space-between; gap: 6px; text-align: left;
      }
      .cat-facet-row:hover { background: rgba(255, 255, 255, 0.08); color: #ffffff; }
      .cat-facet-row.active {
        background: rgba(56, 189, 248, 0.18); border-color: rgba(56, 189, 248, 0.50); color: #ffffff; font-weight: 800;
      }
      .cat-facet-row-left {
        display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .cat-facet-cnt {
        font-size: 10.5px; font-weight: 800; padding: 1px 6px; border-radius: 999px;
        background: rgba(255, 255, 255, 0.07); color: #94a3b8; font-variant-numeric: tabular-nums; flex-shrink: 0;
      }
      .cat-facet-row.active .cat-facet-cnt { background: rgba(56, 189, 248, 0.28); color: #e0f2fe; }
      .cat-facet-chips { display: flex; flex-wrap: wrap; gap: 5px; }
      .cat-facet-chip {
        appearance: none; border: 1px solid rgba(148, 163, 184, 0.24);
        background: rgba(15, 23, 42, 0.72); color: #cbd5e1; border-radius: 999px;
        padding: 3.5px 8px; font-size: 11px; font-weight: 800; cursor: pointer;
        display: inline-flex; align-items: center; gap: 4px; max-width: 100%;
      }
      .cat-facet-chip:hover { background: rgba(30, 41, 59, 0.94); color: #ffffff; }
      .cat-facet-chip.active {
        background: var(--ht-accent-grad, linear-gradient(135deg, #0ea5e9, #2563eb));
        border-color: var(--ht-accent, #38bdf8); color: #ffffff;
      }
      .cat-brand-select {
        width: 100%; min-width: 0; padding: 6px 9px; border-radius: 9px;
        border: 1px solid rgba(148, 163, 184, 0.26); background: rgba(2, 6, 23, 0.65);
        color: #e2e8f0; font-size: 12px; font-weight: 700; outline: none; font-family: inherit;
      }
      .cat-brand-select option { background: #0f172a; color: #f8fafc; }

      .cat-stage { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
      .cat-kpi-bar {
        padding: 9px 12px; display: flex; align-items: center; justify-content: space-between;
        gap: 8px; flex-wrap: wrap;
      }
      .cat-kpi-stats {
        display: flex; align-items: center; gap: 7px; flex-wrap: wrap; font-size: 12px; font-weight: 800; color: #e2e8f0;
      }
      .cat-kpi-sub { font-size: 11px; font-weight: 700; color: #94a3b8; font-variant-numeric: tabular-nums; }
      .cat-live-list-pill {
        display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 999px;
        background: rgba(16, 185, 129, 0.16); border: 1px solid rgba(52, 211, 153, 0.42);
        color: #a7f3d0; font-size: 11.5px; font-weight: 800; font-variant-numeric: tabular-nums;
      }
      .cat-store-tag-opt {
        display: inline-flex; align-items: center; gap: 6px; font-size: 11.5px; font-weight: 700;
        color: #bae6fd; cursor: pointer; padding: 3px 9px; border-radius: 999px;
        background: rgba(14, 165, 233, 0.14); border: 1px solid rgba(56, 189, 248, 0.35);
      }

      .cat-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 10px; min-width: 0; }
      .cat-grid-card {
        background: rgba(15, 23, 42, 0.78); border: 1px solid rgba(148, 163, 184, 0.20);
        border-radius: 16px; overflow: hidden; display: flex; flex-direction: column; min-width: 0;
        transition: transform 0.13s ease, border-color 0.14s ease;
      }
      .cat-grid-card:hover { transform: translateY(-2px); border-color: rgba(148, 163, 184, 0.42); }
      .cat-grid-card.on-list {
        border-color: rgba(52, 211, 153, 0.50); box-shadow: 0 0 0 1px rgba(52, 211, 153, 0.18) inset;
      }
      .cat-grid-card.is-selected {
        border-color: var(--ht-accent, #38bdf8); box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.35);
      }
      .cat-card-media {
        position: relative; height: 116px;
        background: linear-gradient(145deg, rgba(30, 41, 59, 0.65), rgba(15, 23, 42, 0.92));
        display: flex; align-items: center; justify-content: center; cursor: pointer;
        overflow: hidden; border-bottom: 1px solid rgba(148, 163, 184, 0.12);
      }
      .cat-card-img { width: 100%; height: 100%; object-fit: contain; padding: 7px; background: rgba(255, 255, 255, 0.04); display: block; }
      .cat-card-emoji { font-size: 42px; line-height: 1; }
      .cat-media-tl {
        position: absolute; top: 7px; left: 7px; display: flex; flex-direction: column;
        align-items: flex-start; gap: 3px; pointer-events: none;
      }
      .cat-freq-badge {
        font-size: 10px; font-weight: 900; padding: 2px 6px; border-radius: 999px;
        background: rgba(2, 6, 23, 0.80); border: 1px solid rgba(125, 211, 252, 0.42); color: #bae6fd;
      }
      .cat-best-ribbon {
        font-size: 9.5px; font-weight: 900; padding: 2px 6px; border-radius: 999px;
        background: rgba(5, 150, 105, 0.90); border: 1px solid rgba(110, 231, 183, 0.65); color: #ffffff;
      }
      .cat-media-tr { position: absolute; top: 6px; right: 6px; display: flex; align-items: center; gap: 4px; }
      .cat-star-fab {
        appearance: none; width: 29px; height: 29px; border-radius: 999px;
        border: 1px solid rgba(148, 163, 184, 0.36); background: rgba(2, 6, 23, 0.78);
        color: #cbd5e1; font-size: 13px; cursor: pointer;
        display: inline-flex; align-items: center; justify-content: center;
      }
      .cat-star-fab:hover { background: rgba(15, 23, 42, 0.96); }
      .cat-star-fab.on { background: rgba(245, 158, 11, 0.28); border-color: rgba(251, 191, 36, 0.70); color: #fde68a; }
      .cat-sel-chk { width: 20px; height: 20px; accent-color: #38bdf8; cursor: pointer; }
      .cat-card-body {
        padding: 9px 10px 7px; display: flex; flex-direction: column; gap: 5px;
        flex: 1 1 auto; min-width: 0; cursor: pointer;
      }
      .cat-eyebrow {
        display: flex; align-items: center; justify-content: space-between; gap: 5px;
        font-size: 10px; font-weight: 800; color: #94a3b8; min-width: 0;
      }
      .cat-brand-lbl {
        text-transform: uppercase; letter-spacing: 0.04em; color: #7dd3fc;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .cat-card-title {
        font-size: 13px; font-weight: 800; color: #f8fafc; line-height: 1.28;
        display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
      }
      .cat-card-prices { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; margin-top: auto; padding-top: 2px; }
      .cat-price-main { font-size: 14px; font-weight: 900; font-variant-numeric: tabular-nums; }
      .cat-price-main.exact { color: #a7f3d0; }
      .cat-price-main.est { color: #fde68a; }
      .cat-card-footer {
        padding: 7px 9px 9px; border-top: 1px solid rgba(148, 163, 184, 0.12);
        display: flex; align-items: center; gap: 5px;
      }
      .cat-card-add-btn {
        appearance: none; flex: 1 1 auto; min-height: 34px; border-radius: 10px;
        border: 1px solid var(--ht-accent, #38bdf8);
        background: var(--ht-accent-grad, linear-gradient(135deg, #0ea5e9, #2563eb));
        color: #ffffff; font-size: 12px; font-weight: 800; cursor: pointer;
        display: inline-flex; align-items: center; justify-content: center; gap: 4px;
      }
      .cat-card-add-btn:hover:not(:disabled) { filter: brightness(1.08); }
      .cat-card-add-btn:disabled { opacity: 0.5; cursor: not-allowed; }
      .cat-onlist-bar {
        flex: 1 1 auto; display: flex; align-items: center; justify-content: space-between; gap: 5px;
        padding: 2px 2px 2px 8px; border-radius: 10px;
        background: rgba(16, 185, 129, 0.16); border: 1px solid rgba(52, 211, 153, 0.48); min-height: 34px;
      }
      .cat-onlist-lbl { font-size: 11px; font-weight: 900; color: #a7f3d0; white-space: nowrap; }
      .cat-edit-btn {
        appearance: none; width: 34px; height: 34px; border-radius: 10px;
        border: 1px solid rgba(148, 163, 184, 0.24); background: rgba(255, 255, 255, 0.06);
        color: #cbd5e1; font-size: 13px; cursor: pointer; flex-shrink: 0;
        display: inline-flex; align-items: center; justify-content: center;
      }
      .cat-edit-btn:hover { background: rgba(255, 255, 255, 0.15); color: #ffffff; }

      .cat-list-view { display: flex; flex-direction: column; gap: 7px; }
      .cat-list-row {
        background: rgba(15, 23, 42, 0.78); border: 1px solid rgba(148, 163, 184, 0.18);
        border-radius: 14px; padding: 9px 11px; display: flex; align-items: center; gap: 10px; min-width: 0;
      }
      .cat-list-row:hover { border-color: rgba(148, 163, 184, 0.36); }
      .cat-list-row.on-list {
        border-color: rgba(52, 211, 153, 0.45);
        background: linear-gradient(155deg, rgba(16, 185, 129, 0.10), rgba(15, 23, 42, 0.85));
      }
      .cat-list-row.is-selected {
        border-color: var(--ht-accent, #38bdf8); box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.42);
      }
      .cat-list-thumb {
        width: 44px; height: 44px; border-radius: 11px; overflow: hidden; flex-shrink: 0;
        background: rgba(255, 255, 255, 0.06); border: 1px solid rgba(148, 163, 184, 0.18);
        display: flex; align-items: center; justify-content: center; cursor: pointer;
      }
      .cat-list-thumb img { width: 44px; height: 44px; object-fit: cover; display: block; }
      .cat-list-mid { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 3px; cursor: pointer; }
      .cat-list-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
      .cat-load-more { display: flex; align-items: center; justify-content: center; gap: 8px; flex-wrap: wrap; padding: 4px 0; }

      @media (max-width: 900px) {
        .cat-workspace { grid-template-columns: minmax(0, 1fr); }
        .cat-mobile-strips { display: flex; }
        .cat-mobile-filter-btn { display: inline-flex; }
        .cat-sidebar { display: none; }
        .cat-sidebar.mobile-open { display: flex; }
      }
      @media (max-width: 560px) {
        .cat-search-input, .cat-brand-select { font-size: 16px; }
        .cat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
        .cat-card-media { height: 96px; }
        .cat-card-body { padding: 7px 8px 6px; }
        .cat-card-title { font-size: 12px; }
        .cat-card-footer { padding: 6px 7px 7px; gap: 4px; }
        .cat-onlist-bar { padding: 2px 2px 2px 5px; }
        .cat-onlist-lbl { display: none; }
        .cat-list-row { flex-wrap: wrap; }
        .cat-list-mid { flex: 1 1 calc(100% - 64px); }
        .cat-list-right { width: 100%; justify-content: flex-end; }
      }
      /* Catalog Product Detail & DB Editor Modal */
      .catd-hero {
        display: flex; align-items: center; gap: 12px; padding: 10px 12px;
        border-radius: 14px; background: rgba(2, 6, 23, 0.52);
        border: 1px solid rgba(148, 163, 184, 0.18);
      }
      .catd-img-box {
        width: 72px; height: 72px; border-radius: 13px; overflow: hidden; flex-shrink: 0;
        background: rgba(255, 255, 255, 0.06); border: 1px solid rgba(148, 163, 184, 0.20);
        display: flex; align-items: center; justify-content: center; font-size: 32px;
      }
      .catd-img-box img { width: 100%; height: 100%; object-fit: contain; padding: 4px; display: block; }
      .catd-links {
        display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
      }

      @media (max-width: 560px) {
        .sm-row { grid-template-columns: 1fr; }
        .sm-input, .sm-select, .sm-textarea { font-size: 16px; }
        .cal-days-grid, .rec-grid { grid-template-columns: 1fr; }
        .rec-detail-hero { flex-direction: column; }
        .bsk-source-strip { grid-template-columns: 1fr; }
        .trip-summary-strip { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
        .trip-kpi { padding: 8px 9px; }
        .trip-kpi-val { font-size: 14px; }
      }
    `;
  }

  // Render the outer Shadow DOM shell for either Kids Requests Mode (restricted users) or full Adult Mode
  _renderShell(force = false) {
    const isKid = this._isRestricted();
    const userName = this._currentUserName();
    this._modeKey = `${isKid ? 'kid' : 'adult'}:${userName}`;
    if (!force && this.shadowRoot.getElementById('shopRoot')) return;

    if (isKid) {
      this.shadowRoot.innerHTML = `
        <style>${this._getBaseCss()}</style>
        <div class="shop-shell kid-shell" id="shopRoot">
          <div class="kid-hero">
            <h1 class="kid-hero-title">👧 ${this._esc(userName)}'s Shopping Requests</h1>
            <div class="kid-hero-sub">Ask Mom &amp; Dad for favorite snacks, fruit, or school treats!</div>
          </div>

          <div class="sh-shop-panel">
            <div class="kid-form-grid">
              <div class="kid-input-row">
                <input type="text" class="kid-input" id="kidReqName" placeholder="Ask Mom &amp; Dad for something..." autocomplete="off">
                <input type="text" class="kid-input" id="kidReqNote" placeholder="Flavor / brand (optional)" autocomplete="off" style="flex:0.75 1 150px;">
                <button type="button" class="shop-btn primary" id="kidReqSubmit">✨ Send Request</button>
              </div>
            </div>
          </div>

          <div class="sh-shop-panel" id="kidQuickPanel">
            <div class="kid-quick-head">
              <div class="panel-head-left">
                <span class="panel-head-title">⚡ 1-Tap Quick Requests</span>
                <span class="panel-count-pill" id="kidQuickCount"></span>
              </div>
              <input type="search" class="kid-quick-search" id="kidQuickSearch" placeholder="🔍 Find a snack or food..." autocomplete="off">
            </div>
            <div class="kid-cat-strip" id="kidQuickTabs"></div>
            <div class="kid-chips-grid" id="kidQuickGrid"></div>
            <div class="kid-quick-footer" id="kidQuickFooter"></div>
          </div>

          <div class="sh-shop-panel" id="kidStatusPanel"></div>
        </div>
      `;
      this._bindKidShellEvents();
      this._renderKidsQuickRequests();
      return;
    }

    this.shadowRoot.innerHTML = `
      <style>${this._getBaseCss()}</style>
      <div class="shop-shell" id="shopRoot">
        <input type="file" id="scanFileInput" accept="image/*" capture="environment" style="display:none;">
        <div class="shop-topbar" id="shopTopbar"></div>
        <div id="kidsBannerSlot"></div>

        <div class="shop-card shop-quick-card" id="quickAddCard">
          <div class="quick-add-row">
            <div class="quick-input-wrap">
              <input type="text" class="quick-input" id="quickAddInput" placeholder="Add item or UPC barcode (e.g. Milk, 2x Eggs, 078742100456)..." autocomplete="off">
              <button type="button" class="quick-store-tag on" id="quickStoreTag" style="display:none;"></button>
            </div>
            <div class="quick-add-actions">
              <div class="qty-stepper quick-qty-stepper" id="quickQtyStepper">
                <button type="button" class="qty-step-btn is-min" id="quickQtyDec" disabled title="Decrease quantity" aria-label="Decrease quantity">−</button>
                <span class="qty-step-val" id="quickQtyVal">1</span>
                <button type="button" class="qty-step-btn" id="quickQtyInc" title="Increase quantity" aria-label="Increase quantity">+</button>
              </div>
              <button type="button" class="shop-btn primary" id="quickAddBtn">+ Add</button>
            </div>
          </div>
          <div class="shop-ac-list" id="shopAcList"></div>
        </div>

        <div id="storeStripSlot"></div>

        <div class="shop-main-grid">
          <div class="shop-main-col">
            <div id="dietaryBarSlot"></div>
            <div id="aisleListSlot"></div>
            <div id="cartTraySlot"></div>
          </div>
          <div class="shop-side-col">
            <div id="staplesSlot"></div>
            <div id="storeBreakdownSlot"></div>
          </div>
        </div>
      </div>
    `;
    this._bindAdultShellEvents();
  }

  // Bind Kid Mode request form, quick-pick search/category tabs, and 1-tap snack request buttons
  _bindKidShellEvents() {
    const submitBtn = this.shadowRoot.getElementById('kidReqSubmit');
    const nameIn = this.shadowRoot.getElementById('kidReqName');
    const noteIn = this.shadowRoot.getElementById('kidReqNote');
    const submitKid = async () => {
      const name = nameIn ? nameIn.value.trim() : '';
      const note = noteIn ? noteIn.value.trim() : '';
      if (!name) {
        this._toast('Type what you want to ask for first!', 'warn');
        return;
      }
      if (submitBtn) submitBtn.disabled = true;
      try {
        await this._apiCmd('kid_request', {
          name,
          qty: '1',
          note,
          requested_by: this._currentUserName(),
        });
        if (nameIn) nameIn.value = '';
        if (noteIn) noteIn.value = '';
        this._toast(`🎉 Sent "${name}" to Mom & Dad!`, 'success');
      } catch (err) {
        this._toast(`⚠️ ${err.message}`, 'error');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    };
    if (submitBtn) submitBtn.addEventListener('click', submitKid);
    if (nameIn) nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void submitKid(); } });
    if (noteIn) noteIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void submitKid(); } });

    const quickSearch = this.shadowRoot.getElementById('kidQuickSearch');
    if (quickSearch) {
      quickSearch.value = this._kidQuickQuery || '';
      quickSearch.addEventListener('input', () => {
        this._kidQuickQuery = quickSearch.value.trim();
        this._renderKidsQuickRequests();
      });
    }

    const tabsEl = this.shadowRoot.getElementById('kidQuickTabs');
    if (tabsEl) {
      tabsEl.addEventListener('click', (e) => {
        const pill = e.target && e.target.closest ? e.target.closest('[data-kid-cat]') : null;
        if (!pill) return;
        const nextCat = pill.getAttribute('data-kid-cat') || 'all';
        this._kidQuickCat = nextCat;
        this._kidQuickShowAll = false;
        this._renderKidsQuickRequests();
      });
    }

    const gridEl = this.shadowRoot.getElementById('kidQuickGrid');
    if (gridEl) {
      gridEl.addEventListener('click', async (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-kid-chip]') : null;
        if (!btn || btn.disabled) return;
        const item = btn.getAttribute('data-kid-chip');
        const label = btn.getAttribute('data-kid-label') || item;
        if (!item) return;
        btn.disabled = true;
        try {
          await this._apiCmd('kid_request', {
            name: item,
            qty: '1',
            note: '',
            requested_by: this._currentUserName(),
          });
          this._toast(`🎉 Asked Mom & Dad for ${label}!`, 'success');
        } catch (err) {
          this._toast(`⚠️ ${err.message}`, 'error');
          btn.disabled = false;
        }
      });
    }

    const footerEl = this.shadowRoot.getElementById('kidQuickFooter');
    if (footerEl) {
      footerEl.addEventListener('click', (e) => {
        const moreBtn = e.target && e.target.closest ? e.target.closest('[data-kid-more]') : null;
        if (!moreBtn) return;
        this._kidQuickShowAll = !this._kidQuickShowAll;
        this._renderKidsQuickRequests();
      });
    }
  }

  // Bind Adult Mode quick-add (inline qty + pure UPC lookup + autocomplete), file scan input, wheel-to-hscroll strips, and thumbnail fallbacks
  _bindAdultShellEvents() {
    const inputEl = this.shadowRoot.getElementById('quickAddInput');
    const addBtn = this.shadowRoot.getElementById('quickAddBtn');
    const quickQtyDec = this.shadowRoot.getElementById('quickQtyDec');
    const quickQtyInc = this.shadowRoot.getElementById('quickQtyInc');
    const storeTagBtn = this.shadowRoot.getElementById('quickStoreTag');
    const acList = this.shadowRoot.getElementById('shopAcList');
    const fileInput = this.shadowRoot.getElementById('scanFileInput');

    const submitQuickAdd = async (override = null) => {
      const raw = inputEl ? inputEl.value.trim() : '';
      const name = override ? override.name : raw;
      if (!name) return;

      const parsed = this._parseInlineQty(raw);
      const hasInlineQty = Boolean(raw && parsed.qty);
      const upcParsed = !override ? this._extractPureUpc(raw) : { upc: '', qty: '' };
      const pureUpc = upcParsed.upc;
      const stepperQty = Math.max(1, Math.min(99, Number.parseInt(this._quickAddQty, 10) || 1));
      const params = {
        name: (!override && hasInlineQty && parsed.nameQuery) ? parsed.nameQuery : name,
        added_by: this._currentUserName(),
      };
      if (hasInlineQty) {
        params.qty = parsed.qty;
      } else if (stepperQty > 1) {
        params.qty = String(stepperQty);
      } else if (override) {
        params.qty = String(this._displayQtyNum(override));
      }

      if (override) {
        if (override.aisle) params.aisle = override.aisle;
        if (override.brand) params.brand = override.brand;
        if (override.price != null && Number(override.price) > 0) {
          params.price = override.price;
          params.price_source = override.price_source || 'est';
        }
        if (override.image_url) params.image_url = override.image_url;
        if (override.upc) params.upc = override.upc;
        if (override.us_item_id || override.usItemId) {
          params.us_item_id = String(override.us_item_id || override.usItemId);
        }
        if (override.department) params.department = override.department;
      }

      const stores = new Set(override && Array.isArray(override.stores) ? override.stores : []);
      if (this._selectedStore && this._selectedStore !== 'all' && this._selectedStore !== 'any' && this._quickAddUseFilterStore) {
        stores.add(this._selectedStore);
      }
      if (stores.size) {
        params.stores = Array.from(stores).join(',');
      }

      this._acOpen = false;
      if (acList) acList.classList.remove('open');
      if (addBtn) addBtn.disabled = true;
      if (pureUpc) {
        this._toast(`🔍 Looking up UPC ${pureUpc}...`, 'info', 4000);
      }
      try {
        const res = await this._apiCmd('add', params);
        if (inputEl) inputEl.value = '';
        this._acQuery = '';
        this._quickAddQty = 1;
        this._renderQuickQtyStepper();
        const ar = (res && res.action_result) || {};
        const addedItem = ar.item || ar.added || {};
        const resolvedName = String(addedItem.name || params.name || '').trim();
        if (ar.upc_resolved) {
          this._toast(`📊 Found & added "${resolvedName}" (${this._formatUpcSource(ar.upc_source)})`, 'success', 3800);
        } else {
          this._toast(`🛒 Added ${params.qty && params.qty !== '1' ? `${params.qty} × ` : ''}${resolvedName}`, 'success');
        }
      } catch (err) {
        this._toast(`⚠️ ${err.message}`, pureUpc ? 'warn' : 'error', pureUpc ? 5500 : 3500);
      } finally {
        if (addBtn) addBtn.disabled = false;
      }
    };

    if (quickQtyDec) {
      quickQtyDec.addEventListener('click', () => {
        this._quickAddQty = Math.max(1, (Number.parseInt(this._quickAddQty, 10) || 1) - 1);
        this._renderQuickQtyStepper();
      });
    }
    if (quickQtyInc) {
      quickQtyInc.addEventListener('click', () => {
        this._quickAddQty = Math.min(99, (Number.parseInt(this._quickAddQty, 10) || 1) + 1);
        this._renderQuickQtyStepper();
      });
    }
    this._renderQuickQtyStepper();

    if (addBtn) addBtn.addEventListener('click', () => submitQuickAdd(null));
    if (inputEl) {
      inputEl.addEventListener('input', () => {
        this._acQuery = inputEl.value;
        this._acOpen = Boolean(inputEl.value.trim());
        this._renderAutocomplete();
      });
      inputEl.addEventListener('focus', () => {
        if (inputEl.value.trim()) {
          this._acQuery = inputEl.value;
          this._acOpen = true;
          this._renderAutocomplete();
        }
      });
      inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void submitQuickAdd(null);
        } else if (e.key === 'Escape') {
          this._acOpen = false;
          if (acList) acList.classList.remove('open');
        }
      });
    }

    if (storeTagBtn) {
      storeTagBtn.addEventListener('click', () => {
        this._quickAddUseFilterStore = !this._quickAddUseFilterStore;
        this._renderQuickAddStoreTag();
      });
    }

    if (acList) {
      acList.addEventListener('click', async (e) => {
        const purgeBtn = e.target.closest('[data-ac-purge]');
        if (purgeBtn) {
          e.preventDefault();
          e.stopPropagation();
          const key = String(purgeBtn.getAttribute('data-ac-purge') || '').trim();
          const itemName = String(purgeBtn.getAttribute('data-ac-name') || key).trim();
          if (key) {
            await this._purgeHistoryEntry(key, itemName, true);
          }
          return;
        }
        const upcRow = e.target.closest('[data-ac-upc-lookup]');
        if (upcRow) {
          e.preventDefault();
          void submitQuickAdd(null);
          return;
        }
        const row = e.target.closest('[data-ac-idx]');
        if (!row) return;
        const idx = Number(row.getAttribute('data-ac-idx'));
        const list = this._getAutocompleteMatches();
        if (list[idx]) void submitQuickAdd(list[idx]);
      });
    }

    this.shadowRoot.addEventListener('click', (e) => {
      if (!e.target.closest('#quickAddCard')) {
        this._acOpen = false;
        if (acList) acList.classList.remove('open');
      }
      if (!e.target.closest('.shop-swipe-bg')) {
        this.shadowRoot.querySelectorAll('.shop-swipe-shell.is-open').forEach((sh) => {
          sh.classList.remove('is-open', 'is-swiping');
          const r = sh.querySelector('.shop-item-row');
          if (r) r.style.transform = 'translate3d(0, 0, 0)';
        });
      }
    });

    if (fileInput) {
      fileInput.addEventListener('change', async () => {
        const file = fileInput.files && fileInput.files[0];
        fileInput.value = '';
        if (!file) return;
        await this._handleScanFile(file);
      });
    }

    // Desktop mousewheel -> horizontal scroll on overflowing pill strips + ‹/› quick-scroll buttons
    this.shadowRoot.addEventListener('wheel', (e) => {
      if (!e || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const strip = e.target && e.target.closest
        ? e.target.closest('.staples-filter-strip, .staples-aisle-strip, .dietary-claims-strip, .shop-store-strip')
        : null;
      if (!strip || strip.scrollWidth <= strip.clientWidth + 2) return;
      const maxLeft = strip.scrollWidth - strip.clientWidth;
      const atStart = strip.scrollLeft <= 0 && e.deltaY < 0;
      const atEnd = strip.scrollLeft >= maxLeft - 1 && e.deltaY > 0;
      if (atStart || atEnd) return;
      e.preventDefault();
      strip.scrollLeft += e.deltaY;
    }, { passive: false });

    this.shadowRoot.addEventListener('click', (e) => {
      const arrow = e.target && e.target.closest ? e.target.closest('[data-hscroll-dir]') : null;
      if (!arrow) return;
      e.stopPropagation();
      const wrap = arrow.closest('.hstrip-wrap');
      const strip = wrap && wrap.querySelector('.staples-filter-strip, .staples-aisle-strip, .dietary-claims-strip, .shop-store-strip');
      if (!strip) return;
      const dir = Number(arrow.getAttribute('data-hscroll-dir')) || 1;
      strip.scrollBy({ left: dir * 180, behavior: 'smooth' });
    });

    // Graceful image error fallback to aisle emoji
    this.shadowRoot.addEventListener('error', (e) => {
      const img = e.target;
      if (!img || img.tagName !== 'IMG') return;
      if (img.classList.contains('shop-thumb')) {
        const emoji = img.getAttribute('data-fallback-emoji') || '🛒';
        const wrap = img.parentElement;
        if (wrap) wrap.innerHTML = `<span class="shop-thumb-emoji">${this._esc(emoji)}</span>`;
      }
    }, true);
  }

  // Map a dietary/nutrient claim string to its emoji and color tokens
  _claimBadgeStyle(claim) {
    const raw = String(claim || '').trim();
    const lc = raw.toLowerCase();
    const table = [
      [/gluten/, '🌾', '#fbbf24', 'rgba(245, 158, 11, 0.16)', 'rgba(251, 191, 36, 0.42)'],
      [/organic/, '🌱', '#34d399', 'rgba(16, 185, 129, 0.16)', 'rgba(52, 211, 153, 0.42)'],
      [/salt|sodium/, '🧂', '#7dd3fc', 'rgba(56, 189, 248, 0.15)', 'rgba(56, 189, 248, 0.40)'],
      [/sugar/, '🍬', '#f472b6', 'rgba(236, 72, 153, 0.15)', 'rgba(244, 114, 182, 0.40)'],
      [/dairy|lactose/, '🥛', '#67e8f9', 'rgba(6, 182, 212, 0.15)', 'rgba(34, 211, 238, 0.40)'],
      [/peanut|nut/, '🥜', '#fdba74', 'rgba(249, 115, 22, 0.15)', 'rgba(251, 146, 60, 0.40)'],
      [/soy/, '🫘', '#5eead4', 'rgba(20, 184, 166, 0.15)', 'rgba(45, 212, 191, 0.40)'],
      [/protein/, '💪', '#c084fc', 'rgba(168, 85, 247, 0.16)', 'rgba(192, 132, 252, 0.42)'],
      [/whole\s*grain/, '🌾', '#fcd34d', 'rgba(217, 119, 6, 0.16)', 'rgba(251, 191, 36, 0.40)'],
      [/vegan|vegetarian/, '🌿', '#4ade80', 'rgba(34, 197, 94, 0.16)', 'rgba(74, 222, 128, 0.42)'],
      [/non[-\s]*gmo/, '✨', '#a5b4fc', 'rgba(99, 102, 241, 0.16)', 'rgba(129, 140, 248, 0.42)'],
      [/keto/, '🥑', '#bef264', 'rgba(132, 204, 22, 0.16)', 'rgba(163, 230, 53, 0.42)'],
      [/kosher/, '✡️', '#93c5fd', 'rgba(59, 130, 246, 0.16)', 'rgba(96, 165, 250, 0.42)'],
      [/fat/, '💧', '#bae6fd', 'rgba(14, 165, 233, 0.14)', 'rgba(56, 189, 248, 0.36)'],
      [/no\s+(?:artificial|preservative|high\s+fructose)/, '🚫', '#6ee7b7', 'rgba(16, 185, 129, 0.14)', 'rgba(52, 211, 153, 0.36)'],
      [/cage|pasture/, '🥚', '#fde68a', 'rgba(234, 179, 8, 0.16)', 'rgba(250, 204, 21, 0.40)'],
      [/grass[-\s]*fed/, '🐄', '#6ee7b7', 'rgba(16, 185, 129, 0.15)', 'rgba(52, 211, 153, 0.38)'],
      [/wild[-\s]*caught/, '🐟', '#7dd3fc', 'rgba(14, 165, 233, 0.16)', 'rgba(56, 189, 248, 0.40)'],
    ];
    for (const [re, emoji, color, bg, border] of table) {
      if (re.test(lc)) return { label: raw, emoji, color, bg, border };
    }
    return {
      label: raw,
      emoji: '🏷️',
      color: '#cbd5e1',
      bg: 'rgba(148, 163, 184, 0.14)',
      border: 'rgba(148, 163, 184, 0.34)',
    };
  }

  _renderClaimPill(claim, mini = false, modalCls = false) {
    const st = this._claimBadgeStyle(claim);
    const cls = modalCls ? 'sm-claim-pill' : `claim-pill${mini ? ' mini' : ''}`;
    return `<span class="${cls}" style="--cl-col:${st.color};--cl-bg:${st.bg};--cl-bd:${st.border};">${st.emoji} ${this._esc(st.label)}</span>`;
  }

  // Optimistically purge an item from local autocomplete history and Weekly Staples, then delete permanently on backend
  async _purgeHistoryEntry(key, displayName = '', keepAcOpen = false) {
    const normTarget = String(key || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!normTarget) return;
    const matchesHistory = (h) => {
      if (!h) return false;
      const hk = String(h.key || '').trim().toLowerCase().replace(/\s+/g, ' ');
      const hn = String(h.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
      return hk === normTarget || hn === normTarget;
    };
    if (this._data) {
      if (Array.isArray(this._data.history)) {
        this._data.history = this._data.history.filter((h) => !matchesHistory(h));
      }
      if (Array.isArray(this._data.staples)) {
        this._data.staples = this._data.staples.filter((h) => !matchesHistory(h));
      }
    }
    if (keepAcOpen) {
      this._renderAutocomplete();
    }
    try {
      await this._apiCmd('delete_history', { key: normTarget });
      if (keepAcOpen) {
        this._renderAutocomplete();
      }
      this._toast(`🗑️ Removed "${displayName || key}" from history`, 'info');
    } catch (err) {
      this._toast(`⚠️ ${err.message}`, 'error');
      await this._fetchStatus(true);
      if (keepAcOpen) {
        this._renderAutocomplete();
      }
    }
  }

  // Search local product history by name/brand/department/claim/UPC and rank exact UPC hits, prefix matches, then purchase frequency
  _getAutocompleteMatches() {
    const raw = String(this._acQuery || '').trim();
    if (!raw) return [];
    const { nameQuery } = this._parseInlineQty(raw);
    const q = (nameQuery || raw).toLowerCase();
    if (!q) return [];
    const upcQ = q.replace(/[\s-]+/g, '');
    const isDigitQ = /^\d{4,14}$/.test(upcQ);
    const upcQCore = upcQ.replace(/^0+/, '');
    const history = (this._data && Array.isArray(this._data.history)) ? this._data.history : [];
    const matches = history.filter((h) => {
      const nm = String(h && h.name || '').toLowerCase();
      const br = String(h && h.brand || '').toLowerCase();
      const dp = String(h && h.department || '').toLowerCase();
      const cl = Array.isArray(h && h.nutrient_claims) ? h.nutrient_claims.join(' ').toLowerCase() : '';
      const upc = String(h && h.upc || '').replace(/\D+/g, '');
      const upcMatch = Boolean(
        isDigitQ && upc && (
          upc.includes(upcQ) ||
          (upcQCore.length >= 6 && upc.replace(/^0+/, '').includes(upcQCore))
        )
      );
      return nm.includes(q) || br.includes(q) || dp.includes(q) || cl.includes(q) || upcMatch;
    });
    matches.sort((a, b) => {
      if (isDigitQ) {
        const aUpc = String(a && a.upc || '').replace(/\D+/g, '');
        const bUpc = String(b && b.upc || '').replace(/\D+/g, '');
        const aUpcHit = aUpc && (aUpc === upcQ || (upcQCore.length >= 6 && aUpc.replace(/^0+/, '') === upcQCore)) ? 0 : 1;
        const bUpcHit = bUpc && (bUpc === upcQ || (upcQCore.length >= 6 && bUpc.replace(/^0+/, '') === upcQCore)) ? 0 : 1;
        if (aUpcHit !== bUpcHit) return aUpcHit - bUpcHit;
      }
      const aStarts = String(a.name || '').toLowerCase().startsWith(q) ? 0 : 1;
      const bStarts = String(b.name || '').toLowerCase().startsWith(q) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
      return (Number(b.count) || 0) - (Number(a.count) || 0);
    });
    return matches.slice(0, 8);
  }

  // Render the quick-add autocomplete dropdown including direct UPC lookup row when digits are entered
  _renderAutocomplete() {
    const acList = this.shadowRoot && this.shadowRoot.getElementById('shopAcList');
    if (!acList) return;
    if (!this._acOpen) {
      acList.classList.remove('open');
      acList.innerHTML = '';
      return;
    }
    const pureUpcInfo = this._extractPureUpc(this._acQuery);
    const pureUpc = pureUpcInfo.upc;
    const rawQ = String(this._acQuery || '').trim();
    const isDigitQuery = /^\d{4,14}$/.test(rawQ.replace(/[\s-]+/g, '')) || Boolean(pureUpc);
    const matches = this._getAutocompleteMatches();
    if (!matches.length && !pureUpc) {
      acList.classList.remove('open');
      acList.innerHTML = '';
      return;
    }
    const aisleMap = this._getAisleMap();
    const storeMap = this._getStoreMap();
    const upcRowHtml = pureUpc ? `
      <button type="button" class="shop-ac-upc-row" data-ac-upc-lookup="${this._esc(pureUpc)}">
        <span class="shop-ac-left">
          <span style="font-size:16px;">📊</span>
          <span class="shop-ac-text-col">
            <span class="shop-ac-name">Lookup &amp; Add UPC ${this._esc(pureUpc)}${pureUpcInfo.qty ? ` (${this._esc(pureUpcInfo.qty)}×)` : ''}</span>
            <span class="shop-ac-upc-sub">Search Local History, Open Food Facts &amp; UPCitemdb</span>
          </span>
        </span>
        <span class="shop-ac-meta" style="color:#7dd3fc;">↵ Lookup</span>
      </button>
    ` : '';
    const rowsHtml = matches.map((h, i) => {
      const a = aisleMap[h.aisle] || { emoji: '🛒' };
      const p = Number(h.price);
      const pTxt = Number.isFinite(p) && p > 0
        ? `${h.price_source === 'exact' ? '' : 'Est. '}$${p.toFixed(2)}`
        : '';
      const stNames = Array.isArray(h.stores)
        ? h.stores.slice(0, 2).map((sid) => (storeMap[sid] ? storeMap[sid].short : sid)).join(', ')
        : '';
      const miniClaims = Array.isArray(h.nutrient_claims) ? h.nutrient_claims.slice(0, 2) : [];
      const key = String(h.key || h.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
      return `
        <div class="shop-ac-row">
          <button type="button" class="shop-ac-item" data-ac-idx="${i}">
            <span class="shop-ac-left">
              <span>${a.emoji}</span>
              <span class="shop-ac-text-col">
                <span class="shop-ac-name">${this._esc(h.name)}${h.brand ? ` · <span style="opacity:.7;font-weight:600;">${this._esc(h.brand)}</span>` : ''}</span>
                ${miniClaims.length ? `<span class="shop-ac-claims">${miniClaims.map((c) => this._renderClaimPill(c, true)).join('')}</span>` : ''}
              </span>
            </span>
            <span class="shop-ac-meta">
              ${isDigitQuery && h.upc ? `<span style="color:#7dd3fc;">📊 ${this._esc(h.upc)}</span>` : ''}
              ${h.is_staple ? '<span>⭐</span>' : ''}
              ${stNames ? `<span>${this._esc(stNames)}</span>` : ''}
              ${pTxt ? `<span style="color:#fde68a;">${this._esc(pTxt)}</span>` : ''}
            </span>
          </button>
          <button type="button" class="ac-purge-btn" data-ac-purge="${this._esc(key)}" data-ac-name="${this._esc(h.name || key)}" title="Delete permanently from history" aria-label="Delete ${this._esc(h.name || key)} permanently from history">✕</button>
        </div>
      `;
    }).join('');
    acList.innerHTML = upcRowHtml + rowsHtml;
    acList.classList.add('open');
  }

  _renderQuickQtyStepper() {
    if (!this.shadowRoot) return;
    const q = Math.max(1, Math.min(99, Number.parseInt(this._quickAddQty, 10) || 1));
    this._quickAddQty = q;
    const valEl = this.shadowRoot.getElementById('quickQtyVal');
    const decBtn = this.shadowRoot.getElementById('quickQtyDec');
    const incBtn = this.shadowRoot.getElementById('quickQtyInc');
    if (valEl) valEl.textContent = String(q);
    if (decBtn) {
      decBtn.disabled = q <= 1;
      decBtn.classList.toggle('is-min', q <= 1);
    }
    if (incBtn) incBtn.disabled = q >= 99;
  }

  _renderQuickAddStoreTag() {
    const btn = this.shadowRoot && this.shadowRoot.getElementById('quickStoreTag');
    if (!btn) return;
    const settings = this._getSettings();
    const storeMap = this._getStoreMap();
    if (!settings.store_mode || !this._selectedStore || this._selectedStore === 'all' || this._selectedStore === 'any' || !storeMap[this._selectedStore]) {
      btn.style.display = 'none';
      return;
    }
    const st = storeMap[this._selectedStore];
    btn.style.display = '';
    btn.className = `quick-store-tag ${this._quickAddUseFilterStore ? 'on' : ''}`;
    btn.textContent = this._quickAddUseFilterStore ? `📍 ${st.short || st.name} ✓` : `+ Tag ${st.short || st.name}`;
  }

  // ============================================================================
  // CONTENT RENDERING (KIDS REQUESTS MODE, TOPBAR, STORE & DIETARY FILTERS)
  // ============================================================================
  _renderContent() {
    if (!this._initialized) return;
    if (this._isRestricted()) {
      this._renderKidsQuickRequests();
      this._renderKidsStatusPanel();
      return;
    }
    this._renderQuickAddStoreTag();
    this._renderTopbar();
    this._renderKidsBanner();
    this._renderStoreStrip();
    this._renderDietaryBar();
    this._renderAisleList();
    this._renderCartTray();
    this._renderStaplesShelf();
    this._renderStoreBreakdown();
    if (this._catalogOpen) {
      this._renderCatalogBody();
    }
  }

  // Render the active-list search input and dynamic dietary claim filter chips (preserving horizontal scroll)
  _renderDietaryBar() {
    const slot = this.shadowRoot && this.shadowRoot.getElementById('dietaryBarSlot');
    if (!slot) return;
    const metrics = this._getFilteredMetrics();
    const storeActive = metrics.active;
    if (!storeActive.length) {
      this._claimFilter = '';
      this._searchQuery = '';
      slot.innerHTML = '';
      return;
    }

    const claimCounts = new Map();
    for (const it of storeActive) {
      const claims = Array.isArray(it.nutrient_claims) ? it.nutrient_claims : [];
      const seenItem = new Set();
      for (const rawC of claims) {
        const c = String(rawC || '').trim();
        if (!c || seenItem.has(c.toLowerCase())) continue;
        seenItem.add(c.toLowerCase());
        claimCounts.set(c, (claimCounts.get(c) || 0) + 1);
      }
    }
    if (this._claimFilter && !claimCounts.has(this._claimFilter)) {
      this._claimFilter = '';
    }

    const showSearch = storeActive.length >= 4 || Boolean(this._searchQuery.trim());
    const showClaims = claimCounts.size > 0;
    if (!showSearch && !showClaims) {
      slot.innerHTML = '';
      return;
    }

    const sortedClaims = Array.from(claimCounts.entries()).sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
    const prevScrollLeft = slot.querySelector('.dietary-claims-strip')?.scrollLeft || 0;

    slot.innerHTML = `
      <div class="sh-shop-panel dietary-bar">
        ${showSearch ? `
          <div class="dietary-search-wrap">
            <span style="font-size:13px;opacity:.8;">🔍</span>
            <input type="search" class="dietary-search-input" id="shopFilterInput" value="${this._esc(this._searchQuery)}" placeholder="Filter list by name, brand, dept, ingredient, or claim..." autocomplete="off">
            <button type="button" class="dietary-clear-btn" id="shopFilterClear" title="Clear filter" style="${this._searchQuery ? '' : 'display:none;'}">✕</button>
          </div>
        ` : ''}
        ${showClaims ? `
          <div class="dietary-claims-strip">
            <button type="button" class="dietary-filter-chip ${!this._claimFilter ? 'active' : ''}" data-claim-filter="">
              <span>All</span>
              <span class="pill-sub">${storeActive.length}</span>
            </button>
            ${sortedClaims.map(([claim, cnt]) => {
              const st = this._claimBadgeStyle(claim);
              const isAct = this._claimFilter === claim;
              return `
                <button type="button" class="dietary-filter-chip ${isAct ? 'active' : ''}" data-claim-filter="${this._esc(claim)}" style="--cl-col:${st.color};--cl-bg:${st.bg};--cl-bd:${st.border};">
                  <span>${st.emoji} ${this._esc(claim)}</span>
                  <span class="pill-sub">${cnt}</span>
                </button>
              `;
            }).join('')}
          </div>
        ` : ''}
      </div>
    `;

    const strip = slot.querySelector('.dietary-claims-strip');
    if (strip && prevScrollLeft) strip.scrollLeft = prevScrollLeft;

    const searchIn = slot.querySelector('#shopFilterInput');
    const clearBtn = slot.querySelector('#shopFilterClear');
    if (searchIn) {
      searchIn.addEventListener('input', () => {
        this._searchQuery = searchIn.value;
        if (clearBtn) clearBtn.style.display = this._searchQuery ? '' : 'none';
        this._renderAisleList();
      });
      searchIn.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && this._searchQuery) {
          this._searchQuery = '';
          searchIn.value = '';
          if (clearBtn) clearBtn.style.display = 'none';
          this._renderAisleList();
        }
      });
    }
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        this._searchQuery = '';
        if (searchIn) {
          searchIn.value = '';
          searchIn.focus();
        }
        clearBtn.style.display = 'none';
        this._renderAisleList();
      });
    }
    slot.querySelectorAll('[data-claim-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextClaim = btn.getAttribute('data-claim-filter') || '';
        this._claimFilter = (this._claimFilter === nextClaim && nextClaim) ? '' : nextClaim;
        this._renderDietaryBar();
        this._renderAisleList();
      });
    });
  }

  _getKidQuickPicks() {
    const serverPicks = this._data && Array.isArray(this._data.kid_quick_picks)
      ? this._data.kid_quick_picks
      : [];
    return serverPicks.length ? serverPicks : KID_QUICK_CHIPS;
  }

  // Render Kid Mode's categorized quick-request cards with live "Asked" / "On List" status badges
  _renderKidsQuickRequests() {
    if (!this.shadowRoot) return;
    const gridEl = this.shadowRoot.getElementById('kidQuickGrid');
    const tabsEl = this.shadowRoot.getElementById('kidQuickTabs');
    const countEl = this.shadowRoot.getElementById('kidQuickCount');
    const footerEl = this.shadowRoot.getElementById('kidQuickFooter');
    if (!gridEl) return;

    const picks = this._getKidQuickPicks();
    const catsMeta = (this._data && Array.isArray(this._data.kid_quick_categories) && this._data.kid_quick_categories.length)
      ? this._data.kid_quick_categories
      : KID_QUICK_CATEGORIES_FALLBACK;

    if (countEl) {
      countEl.textContent = `${picks.length}`;
    }

    // Track items already pending or on the active shopping list so kids see live status
    const pendingKeys = new Set();
    const onListKeys = new Set();
    const normKey = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const allReqs = (this._data && Array.isArray(this._data.kids_requests)) ? this._data.kids_requests : [];
    for (const r of allReqs) {
      if (!r || !r.name) continue;
      if (r.status === 'pending') pendingKeys.add(normKey(r.name));
      else if (r.status === 'approved' || r.status === 'in_cart') onListKeys.add(normKey(r.name));
    }
    const activeItems = (this._data && Array.isArray(this._data.items)) ? this._data.items : [];
    for (const it of activeItems) {
      if (it && it.name && !it.checked) onListKeys.add(normKey(it.name));
    }

    // Category pill counts
    const catCounts = {};
    for (const p of picks) {
      const cid = String(p.category || 'snacks');
      catCounts[cid] = (catCounts[cid] || 0) + 1;
    }
    if (this._kidQuickCat !== 'all' && !catCounts[this._kidQuickCat]) {
      this._kidQuickCat = 'all';
    }

    if (tabsEl) {
      const catButtons = [
        `<button type="button" class="kid-cat-pill ${this._kidQuickCat === 'all' ? 'active' : ''}" data-kid-cat="all">
          <span>✨</span><span>Favorites</span><span class="kid-cat-count">${picks.length}</span>
        </button>`,
      ];
      for (const cm of catsMeta) {
        const cnt = catCounts[cm.id] || 0;
        if (!cnt) continue;
        catButtons.push(
          `<button type="button" class="kid-cat-pill ${this._kidQuickCat === cm.id ? 'active' : ''}" data-kid-cat="${this._esc(cm.id)}">
            <span>${cm.emoji}</span><span>${this._esc(cm.label)}</span><span class="kid-cat-count">${cnt}</span>
          </button>`
        );
      }
      tabsEl.innerHTML = catButtons.join('');
    }

    const q = String(this._kidQuickQuery || '').trim().toLowerCase();
    const qTokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const filtered = picks.filter((p) => {
      if (this._kidQuickCat !== 'all' && String(p.category || 'snacks') !== this._kidQuickCat) {
        return false;
      }
      if (!qTokens.length) return true;
      const hay = `${p.label || ''} ${p.name || ''} ${p.brand || ''} ${p.category || ''}`.toLowerCase();
      return qTokens.every((tok) => hay.includes(tok));
    });

    const limit = (!qTokens.length && this._kidQuickCat === 'all' && !this._kidQuickShowAll) ? 12 : filtered.length;
    const shown = filtered.slice(0, limit);

    if (!shown.length) {
      gridEl.innerHTML = `<div class="shop-empty" style="grid-column:1/-1;">No matching quick picks — type anything you want in the box above!</div>`;
      if (footerEl) footerEl.innerHTML = '';
      return;
    }

    gridEl.innerHTML = shown.map((c) => {
      const k = normKey(c.name);
      const isPending = pendingKeys.has(k);
      const isOnList = !isPending && onListKeys.has(k);
      const cls = isPending ? 'is-pending' : (isOnList ? 'is-on-list' : '');
      const img = c.image_url ? this._esc(c.image_url) : '';
      const emoji = c.emoji || '✨';
      const label = c.label || c.name;
      const brand = c.brand ? String(c.brand).trim() : '';
      const mediaHtml = img
        ? `<span class="kid-chip-media"><img class="kid-chip-thumb" src="${img}" alt="" loading="lazy" onerror="this.parentElement.classList.add('is-emoji');this.replaceWith(document.createTextNode('${emoji}'));"></span>`
        : `<span class="kid-chip-media is-emoji">${emoji}</span>`;
      const badgeHtml = isPending
        ? `<span class="kid-chip-badge pending">⏳ Asked</span>`
        : (isOnList ? `<span class="kid-chip-badge on-list">✅ On List</span>` : '');
      return `
        <button type="button" class="kid-quick-chip ${cls}" data-kid-chip="${this._esc(c.name)}" data-kid-label="${this._esc(label)}" ${isPending ? 'disabled' : ''}>
          ${mediaHtml}
          <span class="kid-chip-body">
            <span class="kid-chip-label">${this._esc(label)}</span>
            ${(brand || badgeHtml) ? `<span class="kid-chip-meta">${badgeHtml}${brand ? `<span class="kid-chip-brand">${this._esc(brand)}</span>` : ''}</span>` : ''}
          </span>
        </button>
      `;
    }).join('');

    if (footerEl) {
      if (!qTokens.length && this._kidQuickCat === 'all' && filtered.length > 12) {
        footerEl.innerHTML = `
          <button type="button" class="kid-quick-more" data-kid-more="1">
            ${this._kidQuickShowAll ? 'Show Fewer ▲' : `Show All ${filtered.length} Favorites ▼`}
          </button>
        `;
      } else {
        footerEl.innerHTML = '';
      }
    }
  }

  // Render the signed-in child's active request history with pending / approved / in-cart status pills
  _renderKidsStatusPanel() {
    const panel = this.shadowRoot && this.shadowRoot.getElementById('kidStatusPanel');
    if (!panel) return;
    const userName = this._currentUserName();
    const allReqs = (this._data && Array.isArray(this._data.kids_requests)) ? this._data.kids_requests : [];
    const myReqs = allReqs.filter((r) => {
      if (!r || r.status === 'dismissed') return false;
      const by = String(r.requested_by || '').trim().toLowerCase();
      return !by || by === userName.toLowerCase();
    }).slice().sort((a, b) => (Number(b.requested_at) || 0) - (Number(a.requested_at) || 0));

    if (this._loading && !this._data) {
      panel.innerHTML = `<div class="shop-empty">Loading your requests...</div>`;
      return;
    }
    if (!myReqs.length) {
      panel.innerHTML = `
        <div class="panel-head-title">📝 Your Requests</div>
        <div class="shop-empty">No requests yet — type something above or tap a snack chip!</div>
      `;
      return;
    }

    const statusMeta = (status) => {
      if (status === 'in_cart') return { cls: 'in_cart', text: '🛒 In Cart!' };
      if (status === 'approved') return { cls: 'approved', text: '✅ Approved — On the List!' };
      return { cls: 'pending', text: '⏳ Waiting for Mom & Dad' };
    };

    panel.innerHTML = `
      <div class="panel-head-left">
        <span class="panel-head-title">📝 Your Requests</span>
        <span class="panel-count-pill">${myReqs.length}</span>
      </div>
      <div class="aisles-stack">
        ${myReqs.map((r) => {
          const sm = statusMeta(r.status);
          return `
            <div class="kid-status-row">
              <div>
                <div class="kid-req-name">${this._esc(r.name)}${this._displayQtyNum(r) > 1 ? ` <span class="shop-qty-pill">${this._displayQtyNum(r)}</span>` : ''}</div>
                ${r.note ? `<div class="kid-req-note">${this._esc(r.note)}</div>` : ''}
              </div>
              <span class="kid-status-pill ${sm.cls}">${sm.text}</span>
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  // Compute store-filtered active/checked item subsets and estimated list/cart totals for KPIs and subviews
  _getFilteredMetrics() {
    const items = (this._data && Array.isArray(this._data.items)) ? this._data.items : [];
    const settings = this._getSettings();
    const filter = settings.store_mode ? this._selectedStore : 'all';

    const matchesFilter = (it) => {
      const stores = Array.isArray(it && it.stores) ? it.stores : [];
      if (filter === 'all') return true;
      if (filter === 'any') return stores.length === 0;
      return stores.includes(filter);
    };

    const filtered = items.filter(matchesFilter);
    const active = filtered.filter((it) => !it.checked);
    const checked = filtered.filter((it) => Boolean(it.checked));

    let listTotal = 0;
    for (const it of active) {
      const p = this._resolveItemPrice(it, filter);
      if (p) listTotal += p.price;
    }
    let cartTotal = 0;
    for (const it of checked) {
      const p = this._resolveItemPrice(it, filter);
      if (p) cartTotal += p.price;
    }

    return {
      filter,
      active,
      checked,
      activeCount: active.length,
      cartCount: checked.length,
      listTotal: Math.round(listTotal * 100) / 100,
      cartTotal: Math.round(cartTotal * 100) / 100,
    };
  }

  // Render executive KPI pills and topbar action buttons (Walmart Cart, AI Scan, Catalog, Baskets, Settings)
  _renderTopbar() {
    const bar = this.shadowRoot && this.shadowRoot.getElementById('shopTopbar');
    if (!bar) return;
    const metrics = this._getFilteredMetrics();
    const filterLabel = this._getActiveFilterLabel(metrics.filter);

    const allActive = (this._data && Array.isArray(this._data.items))
      ? this._data.items.filter((i) => !i.checked)
      : [];
    const baskets = (this._data && Array.isArray(this._data.baskets)) ? this._data.baskets : [];
    const catalogCount = Number(
      this._data && this._data.history_total != null
        ? this._data.history_total
        : (this._data && Array.isArray(this._data.history) ? this._data.history.length : 0)
    ) || 0;
    const walmartActiveCount = allActive.filter((i) => Array.isArray(i.stores) && i.stores.includes('walmart')).length;
    const showWalmartCartBtn = walmartActiveCount > 0 || this._selectedStore === 'walmart';

    bar.innerHTML = `
      <div class="shop-title-block">
        <div class="shop-title-row">
          <h1 class="shop-title">🛒 Family Shopping List</h1>
          ${filterLabel ? `<button type="button" class="shop-filter-tag" id="clearStoreFilterBtn" title="Clear store filter">${this._esc(filterLabel)} ✕</button>` : ''}
        </div>
        <div class="shop-kpi-row">
          <span class="shop-kpi-pill">${metrics.activeCount} To Buy</span>
          <span class="shop-kpi-pill">${metrics.cartCount} In Cart</span>
          <span class="shop-kpi-pill est">Est. List Total ${this._fmtMoney(metrics.listTotal)}</span>
          <span class="shop-kpi-pill cart">In-Cart Total ${this._fmtMoney(metrics.cartTotal)}</span>
        </div>
      </div>
      <div class="shop-actions">
        ${showWalmartCartBtn ? `<button type="button" class="shop-btn walmart" id="btnSendWalmart">🛒 Send to Walmart (${walmartActiveCount})</button>` : ''}
        <button type="button" class="shop-btn primary" id="btnScanSnap">📷 Scan / Snap</button>
        <button type="button" class="shop-btn" id="btnShopCatalog">📚 Catalog${catalogCount > 0 ? `<span class="btn-count-pill">${catalogCount}</span>` : ''}</button>
        <button type="button" class="shop-btn" id="btnShopBaskets">🧺 Baskets${baskets.length > 0 ? `<span class="btn-count-pill">${baskets.length}</span>` : ''}</button>
        <button type="button" class="shop-btn" id="btnShopSettings">⚙️ Settings</button>
        <button type="button" class="shop-btn sm" id="btnRefresh" title="Sync with HA To-Do" style="flex:0 0 auto;">${this._loading ? '…' : '↻'}</button>
      </div>
    `;

    const clearFilter = bar.querySelector('#clearStoreFilterBtn');
    if (clearFilter) {
      clearFilter.addEventListener('click', () => this._setSelectedStore('all'));
    }
    const wmBtn = bar.querySelector('#btnSendWalmart');
    if (wmBtn) {
      wmBtn.addEventListener('click', () => this._openWalmartCartModal());
    }
    const scanBtn = bar.querySelector('#btnScanSnap');
    if (scanBtn) {
      scanBtn.addEventListener('click', () => {
        const fi = this.shadowRoot.getElementById('scanFileInput');
        if (fi) fi.click();
      });
    }
    const catBtn = bar.querySelector('#btnShopCatalog');
    if (catBtn) catBtn.addEventListener('click', () => this._openCatalogModal());
    const bskBtn = bar.querySelector('#btnShopBaskets');
    if (bskBtn) bskBtn.addEventListener('click', () => this._openBasketsModal('baskets'));
    const setBtn = bar.querySelector('#btnShopSettings');
    if (setBtn) setBtn.addEventListener('click', () => this._openSettingsModal('stores'));
    const refBtn = bar.querySelector('#btnRefresh');
    if (refBtn) refBtn.addEventListener('click', () => this._fetchStatus(false));
  }

  // Render the parent approval banner for pending kid requests with 1-tap Approve / Dismiss actions
  _renderKidsBanner() {
    const slot = this.shadowRoot && this.shadowRoot.getElementById('kidsBannerSlot');
    if (!slot) return;
    const reqs = (this._data && Array.isArray(this._data.kids_requests))
      ? this._data.kids_requests.filter((r) => r && r.status === 'pending')
      : [];
    if (!reqs.length) {
      slot.innerHTML = '';
      return;
    }

    slot.innerHTML = `
      <div class="kids-banner">
        <div class="kids-banner-head">
          <span>👧 Kids Requests (${reqs.length} waiting)</span>
        </div>
        <div class="kids-req-list">
          ${reqs.map((r) => `
            <div class="kids-req-row">
              <div class="kids-req-info">
                <span class="kid-who-pill">👧 ${this._esc(r.requested_by || 'Kid')}</span>
                <span class="kid-req-name">${this._esc(r.name)}</span>
                ${this._displayQtyNum(r) > 1 ? `<span class="shop-qty-pill">${this._displayQtyNum(r)}</span>` : ''}
                ${r.note ? `<span class="kid-req-note">"${this._esc(r.note)}"</span>` : ''}
              </div>
              <div class="kids-req-btns">
                <button type="button" class="shop-btn sm success" data-approve-kid="${this._esc(r.id)}">✅ Approve</button>
                <button type="button" class="shop-btn sm danger" data-dismiss-kid="${this._esc(r.id)}">✕ Dismiss</button>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    `;

    slot.querySelectorAll('[data-approve-kid]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const reqId = btn.getAttribute('data-approve-kid');
        btn.disabled = true;
        try {
          await this._apiCmd('approve_kid', { req_id: reqId });
          this._toast('✅ Approved & added to list!', 'success');
        } catch (err) {
          this._toast(`⚠️ ${err.message}`, 'error');
        }
      });
    });

    slot.querySelectorAll('[data-dismiss-kid]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const reqId = btn.getAttribute('data-dismiss-kid');
        btn.disabled = true;
        try {
          await this._apiCmd('dismiss_kid', { req_id: reqId });
          this._toast('Request dismissed');
        } catch (err) {
          this._toast(`⚠️ ${err.message}`, 'error');
        }
      });
    });
  }

  _setSelectedStore(storeId) {
    this._selectedStore = storeId || 'all';
    try { window.sessionStorage.setItem('hub_shop_store', this._selectedStore); } catch (_) {}
    this._renderContent();
  }

  // Render horizontal store filter pills with per-store item counts and estimated totals
  _renderStoreStrip() {
    const slot = this.shadowRoot && this.shadowRoot.getElementById('storeStripSlot');
    if (!slot) return;
    const settings = this._getSettings();
    if (!settings.store_mode) {
      slot.innerHTML = '';
      return;
    }

    const items = (this._data && Array.isArray(this._data.items)) ? this._data.items.filter((i) => !i.checked) : [];
    const anyItems = items.filter((i) => !Array.isArray(i.stores) || i.stores.length === 0);
    let anyTotal = 0;
    for (const it of anyItems) {
      const p = this._resolveItemPrice(it, 'any');
      if (p) anyTotal += p.price;
    }

    const prevLeft = slot.querySelector('.shop-store-strip')?.scrollLeft || 0;
    slot.innerHTML = `
      <div class="shop-store-strip">
        <button type="button" class="shop-store-pill ${this._selectedStore === 'all' ? 'active active-all' : ''}" data-store-id="all">
          <span>🏪 All Stores</span>
          <span class="pill-sub">${items.length}</span>
        </button>
        ${settings.stores.map((st) => {
          const matched = items.filter((i) => Array.isArray(i.stores) && i.stores.includes(st.id));
          let tot = 0;
          for (const it of matched) {
            const p = this._resolveItemPrice(it, st.id);
            if (p) tot += p.price;
          }
          const stat = { count: matched.length, total: Math.round(tot * 100) / 100 };
          const isAct = this._selectedStore === st.id;
          return `
            <button type="button" class="shop-store-pill ${isAct ? 'active' : ''}" data-store-id="${this._esc(st.id)}" style="--pill-col:${this._esc(st.color || '#38bdf8')};">
              <span class="store-dot" style="background:${this._esc(st.color || '#38bdf8')};"></span>
              <span>${this._esc(st.short || st.name)}</span>
              <span class="pill-sub">${stat.count || 0}${stat.total > 0 ? ` · $${Number(stat.total).toFixed(0)}` : ''}</span>
            </button>
          `;
        }).join('')}
        <button type="button" class="shop-store-pill ${this._selectedStore === 'any' ? 'active' : ''}" data-store-id="any">
          <span>📦 Any Store</span>
          <span class="pill-sub">${anyItems.length}${anyTotal > 0 ? ` · $${anyTotal.toFixed(0)}` : ''}</span>
        </button>
      </div>
    `;
    const strip = slot.querySelector('.shop-store-strip');
    if (strip && prevLeft) strip.scrollLeft = prevLeft;
    slot.querySelectorAll('[data-store-id]').forEach((btn) => {
      btn.addEventListener('click', () => this._setSelectedStore(btn.getAttribute('data-store-id')));
    });
  }

  async _toggleItemChecked(itemId) {
    if (!itemId) return;
    if (this._data && Array.isArray(this._data.items)) {
      const target = this._data.items.find((i) => i.id === itemId);
      if (target) {
        target.checked = !target.checked;
        this._renderContent();
      }
    }
    try {
      await this._apiCmd('toggle', { id: itemId });
    } catch (err) {
      this._toast(`⚠️ ${err.message}`, 'error');
      await this._fetchStatus(true);
    }
  }

  _getActiveFilterLabel(filterId = null) {
    const settings = this._getSettings();
    const filter = filterId || (settings.store_mode ? this._selectedStore : 'all');
    if (filter === 'any') return 'Any Store';
    if (filter && filter !== 'all') {
      const sm = this._getStoreMap()[filter];
      return sm ? (sm.short || sm.name) : filter;
    }
    return '';
  }

  // Filter store-scoped active items further by selected dietary claim and multi-token search query
  _getVisibleActiveItems() {
    const metrics = this._getFilteredMetrics();
    let active = metrics.active;
    if (this._claimFilter) {
      const targetClaim = this._claimFilter.toLowerCase();
      active = active.filter((it) =>
        Array.isArray(it.nutrient_claims) && it.nutrient_claims.some((c) => String(c || '').trim().toLowerCase() === targetClaim)
      );
    }
    const qTokens = String(this._searchQuery || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (qTokens.length) {
      active = active.filter((it) => {
        const hay = [
          it.name,
          it.brand,
          it.department,
          Array.isArray(it.department_path) ? it.department_path.join(' ') : '',
          it.ingredients,
          it.note,
          Array.isArray(it.nutrient_claims) ? it.nutrient_claims.join(' ') : '',
          Array.isArray(it.allergens) ? it.allergens.join(' ') : '',
        ].filter(Boolean).join(' ').toLowerCase();
        return qTokens.every((tok) => hay.includes(tok));
      });
    }
    return { metrics, active };
  }

  // ============================================================================
  // AISLE-GROUPED ACTIVE LIST, SWIPE-TO-DELETE & IN-CART TRAY
  // ============================================================================

  // Group visible active items by aisle with collapsible subtotals, qty steppers, Select All to Cart, and touch swipe-left-to-delete
  _renderAisleList() {
    const slot = this.shadowRoot && this.shadowRoot.getElementById('aisleListSlot');
    if (!slot) return;
    if (this._error && !this._data) {
      slot.innerHTML = `<div class="sh-shop-panel"><div class="shop-empty">⚠️ ${this._esc(this._error)}</div></div>`;
      return;
    }
    if (this._loading && !this._data) {
      slot.innerHTML = `<div class="sh-shop-panel"><div class="shop-empty">Loading shopping list...</div></div>`;
      return;
    }

    const { metrics, active } = this._getVisibleActiveItems();
    const storeActive = metrics.active;
    if (!storeActive.length) {
      slot.innerHTML = `
        <div class="sh-shop-panel">
          <div class="shop-empty">
            ${this._selectedStore !== 'all'
              ? 'No items for this store filter — add one above or switch back to All Stores!'
              : '🎉 Your shopping list is clear! Add items above, tap a Weekly Staple, or scan a photo.'}
          </div>
        </div>
      `;
      return;
    }

    if (!active.length) {
      slot.innerHTML = `
        <div class="sh-shop-panel">
          <div class="shop-empty">
            <div>No active items match${this._claimFilter ? ` "${this._esc(this._claimFilter)}"` : ''}${this._searchQuery ? ` "${this._esc(this._searchQuery)}"` : ''}.</div>
            <div style="margin-top:10px;">
              <button type="button" class="shop-btn sm" id="resetListFilterBtn">Reset Dietary / Search Filter</button>
            </div>
          </div>
        </div>
      `;
      slot.querySelector('#resetListFilterBtn')?.addEventListener('click', () => {
        this._claimFilter = '';
        this._searchQuery = '';
        this._renderDietaryBar();
        this._renderAisleList();
      });
      return;
    }

    const storeLabel = this._getActiveFilterLabel(metrics.filter);
    const filterParts = [];
    if (storeLabel) filterParts.push(storeLabel);
    if (this._claimFilter) filterParts.push(this._claimFilter);
    if (this._searchQuery.trim()) filterParts.push(`"${this._searchQuery.trim()}"`);
    const selectAllLabel = storeLabel
      ? `☑️ All ${storeLabel} to Cart (${active.length})`
      : '☑️ Select All to Cart';

    const aisles = this._getAisles();
    const aisleMap = this._getAisleMap();
    const settings = this._getSettings();
    const storeMap = this._getStoreMap();

    const grouped = new Map();
    for (const a of aisles) grouped.set(a.id, []);
    for (const it of active) {
      const aid = it.aisle && grouped.has(it.aisle) ? it.aisle : 'other';
      if (!grouped.has(aid)) grouped.set(aid, []);
      grouped.get(aid).push(it);
    }

    const sectionsHtml = [];
    for (const [aid, list] of grouped.entries()) {
      if (!list.length) continue;
      const meta = aisleMap[aid] || { id: aid, name: aid.replace(/_/g, ' '), emoji: '🛒' };
      const isCol = Boolean(this._collapsedAisles[aid]);
      let aisleTot = 0;
      for (const it of list) {
        const p = this._resolveItemPrice(it, metrics.filter);
        if (p) aisleTot += p.price;
      }

      sectionsHtml.push(`
        <div class="sh-shop-panel aisle-card ${isCol ? 'collapsed' : ''}">
          <div class="panel-toggle-head" data-toggle-aisle="${this._esc(aid)}">
            <div class="panel-head-left">
              <span>${meta.emoji}</span>
              <span class="panel-head-title">${this._esc(meta.name)}</span>
              <span class="panel-count-pill">${list.length}</span>
            </div>
            <div class="panel-head-right">
              ${aisleTot > 0 ? `<span class="panel-subtotal">${this._fmtMoney(aisleTot)}</span>` : ''}
              <span class="chev-icon">▼</span>
            </div>
          </div>
          ${isCol ? '' : `
            <div class="aisle-items">
              ${list.map((it) => {
                const pInfo = this._resolveItemPrice(it, metrics.filter);
                const best = settings.store_mode ? this._getBestStoreInfo(it, storeMap) : null;
                const stores = Array.isArray(it.stores) ? it.stores : [];
                const claims = Array.isArray(it.nutrient_claims) ? it.nutrient_claims.slice(0, 3) : [];
                const qtyNum = this._displayQtyNum(it);
                const atMinQty = qtyNum <= 1;
                const atMaxQty = qtyNum >= 99;
                const qtyDisplay = String(qtyNum);
                return `
                  <div class="shop-swipe-shell" data-swipe-shell="${this._esc(it.id)}">
                    <div class="shop-swipe-bg">
                      <button type="button" class="shop-swipe-del-btn" data-swipe-del="${this._esc(it.id)}" title="Delete item">🗑️ Delete</button>
                    </div>
                    <div class="shop-item-row" data-item-id="${this._esc(it.id)}">
                      <button type="button" class="shop-check-hit" data-check-id="${this._esc(it.id)}" title="Mark in cart">
                        <span class="shop-check-circle">✓</span>
                      </button>
                      <div class="shop-thumb-wrap">
                        ${it.image_url
                          ? `<img class="shop-thumb" src="${this._esc(it.image_url)}" alt="" decoding="sync" data-fallback-emoji="${this._esc(meta.emoji)}">`
                          : `<span class="shop-thumb-emoji">${meta.emoji}</span>`}
                      </div>
                      <div class="shop-item-mid" data-open-edit="${this._esc(it.id)}">
                        <div class="shop-item-top">
                          <span class="shop-item-name">${this._esc(it.name)}</span>
                          ${it.brand ? `<span class="shop-brand-pill">${this._esc(it.brand)}</span>` : ''}
                        </div>
                        <div class="shop-item-meta">
                          ${it.note ? `<span class="shop-note-txt">${this._esc(it.note)}</span>` : ''}
                          ${it.added_by ? `<span class="shop-by-tag">· ${this._esc(it.added_by)}</span>` : ''}
                          ${settings.store_mode && stores.length ? stores.map((sid) => {
                            const sm = storeMap[sid];
                            const col = sm ? sm.color : '#38bdf8';
                            const lbl = sm ? (sm.short || sm.name) : sid;
                            const spEntry = this._parseStorePriceEntry(it.store_prices && it.store_prices[sid]);
                            return `<span class="store-chip" style="border-color:${this._esc(col)}66;"><span class="store-dot" style="background:${this._esc(col)};width:6px;height:6px;"></span>${this._esc(lbl)}${spEntry ? ` $${spEntry.price.toFixed(2)}` : ''}</span>`;
                          }).join('') : ''}
                          ${claims.map((c) => this._renderClaimPill(c, false)).join('')}
                        </div>
                      </div>
                      <div class="shop-item-right">
                        <div class="qty-stepper">
                          <button type="button" class="qty-step-btn${atMinQty ? ' is-min' : ''}" data-qty-dec="${this._esc(it.id)}" ${atMinQty ? 'disabled' : ''} title="Decrease quantity" aria-label="Decrease quantity">−</button>
                          <span class="qty-step-val" title="${this._esc(qtyDisplay)}">${this._esc(qtyDisplay)}</span>
                          <button type="button" class="qty-step-btn" data-qty-inc="${this._esc(it.id)}" ${atMaxQty ? 'disabled' : ''} title="Increase quantity" aria-label="Increase quantity">+</button>
                        </div>
                        ${pInfo || best ? `
                          <div class="price-col">
                            ${pInfo ? `<span class="price-badge ${pInfo.source === 'exact' ? 'exact' : 'est'}">${pInfo.source === 'exact' ? '' : 'Est. '}$${pInfo.price.toFixed(2)}</span>` : ''}
                            ${best ? `<span class="best-badge">Best: ${this._esc(best.short)} $${best.price.toFixed(2)}</span>` : ''}
                          </div>
                        ` : ''}
                        <button type="button" class="edit-dots-btn" data-open-edit="${this._esc(it.id)}" title="Edit item">⋯</button>
                        <button type="button" class="item-del-btn" data-delete-id="${this._esc(it.id)}" title="Remove item" aria-label="Remove item">✕</button>
                      </div>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          `}
        </div>
      `);
    }

    slot.innerHTML = `
      <div class="aisles-stack">
        <div class="aisle-action-strip">
          <div class="aisle-action-summary">
            <span>${active.length} item${active.length === 1 ? '' : 's'}</span>
            ${filterParts.length ? `<span class="aisle-action-filter">· ${this._esc(filterParts.join(' · '))}</span>` : ''}
          </div>
          <div class="aisle-action-btns">
            <button type="button" class="shop-btn sm success" id="btnSelectAllToCart">${this._esc(selectAllLabel)}</button>
            <button type="button" class="shop-btn sm" id="btnSaveListBasket">💾 Save Basket</button>
          </div>
        </div>
        ${sectionsHtml.join('')}
      </div>
    `;

    const allCartBtn = slot.querySelector('#btnSelectAllToCart');
    if (allCartBtn) {
      allCartBtn.addEventListener('click', async () => {
        const ids = active.map((i) => i.id).filter(Boolean);
        if (!ids.length) return;
        allCartBtn.disabled = true;
        const prevCollapsed = this._cartCollapsed;
        this._cartCollapsed = false;
        try { window.sessionStorage.setItem('hub_shop_cart_open', '1'); } catch (_) {}
        try {
          const res = await this._apiCmd('check_all', { checked: '1', ids: ids.join(',') });
          const n = (res && res.action_result && res.action_result.updated_count != null)
            ? Number(res.action_result.updated_count)
            : ids.length;
          this._toast(`🛒 Moved ${n} item${n === 1 ? '' : 's'} to cart`, 'success');
        } catch (err) {
          this._cartCollapsed = prevCollapsed;
          try { window.sessionStorage.setItem('hub_shop_cart_open', prevCollapsed ? '0' : '1'); } catch (_) {}
          allCartBtn.disabled = false;
          this._toast(`⚠️ ${err.message}`, 'error');
        }
      });
    }

    const saveBasketBtn = slot.querySelector('#btnSaveListBasket');
    if (saveBasketBtn) {
      saveBasketBtn.addEventListener('click', () => {
        const defStore = (metrics.filter && metrics.filter !== 'all' && metrics.filter !== 'any') ? metrics.filter : '';
        this._openBasketsModal('baskets', {
          saveOpen: true,
          source: 'view',
          defaultName: storeLabel && storeLabel !== 'Any Store' ? `${storeLabel} Starter Basket` : '',
          store: defStore,
        });
      });
    }

    slot.querySelectorAll('[data-toggle-aisle]').forEach((hdr) => {
      hdr.addEventListener('click', () => {
        const aid = hdr.getAttribute('data-toggle-aisle');
        this._collapsedAisles[aid] = !this._collapsedAisles[aid];
        try { window.sessionStorage.setItem('hub_shop_aisles_col', JSON.stringify(this._collapsedAisles)); } catch (_) {}
        this._renderAisleList();
      });
    });

    slot.querySelectorAll('.qty-stepper').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
      });
    });

    slot.querySelectorAll('[data-qty-dec]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._adjustItemQty(btn.getAttribute('data-qty-dec'), -1);
      });
    });

    slot.querySelectorAll('[data-qty-inc]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this._adjustItemQty(btn.getAttribute('data-qty-inc'), 1);
      });
    });

    slot.querySelectorAll('[data-check-id]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this._toggleItemChecked(btn.getAttribute('data-check-id'));
      });
    });

    const closeOpenSwipes = (exceptShell = null) => {
      slot.querySelectorAll('.shop-swipe-shell.is-open').forEach((sh) => {
        if (exceptShell && sh === exceptShell) return;
        sh.classList.remove('is-open', 'is-swiping');
        const r = sh.querySelector('.shop-item-row');
        if (r) r.style.transform = 'translate3d(0, 0, 0)';
      });
    };

    slot.querySelectorAll('[data-delete-id]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeOpenSwipes();
        void this._deleteItemById(btn.getAttribute('data-delete-id'));
      });
    });

    slot.querySelectorAll('[data-swipe-del]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this._deleteItemById(btn.getAttribute('data-swipe-del'));
      });
    });

    // Touch swipe-left-to-delete gesture: locks axis on first 8px movement, reveals Delete at -52px, auto-deletes past -115px
    slot.querySelectorAll('.shop-swipe-shell .shop-item-row').forEach((row) => {
      const shell = row.closest('.shop-swipe-shell');
      const itemId = row.getAttribute('data-item-id');
      if (!shell || !itemId) return;

      let active = false;
      let startX = 0;
      let startY = 0;
      let baseOffset = 0;
      let lastOffset = 0;
      let locked = '';

      row.addEventListener('touchstart', (e) => {
        if (!e.touches || e.touches.length !== 1) return;
        if (row.dataset.deleting === '1') return;
        if (e.target && e.target.closest('button, input, a, select, textarea')) return;
        closeOpenSwipes(shell);
        active = true;
        locked = '';
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        baseOffset = shell.classList.contains('is-open') ? -86 : 0;
        lastOffset = baseOffset;
      }, { passive: true });

      row.addEventListener('touchmove', (e) => {
        if (!active || locked === 'v') return;
        if (!e.touches || e.touches.length !== 1) return;
        const dx = e.touches[0].clientX - startX;
        const dy = e.touches[0].clientY - startY;
        if (!locked) {
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          if (Math.abs(dy) > Math.abs(dx) || (baseOffset === 0 && dx > 0)) {
            locked = 'v';
            active = false;
            shell.classList.remove('is-swiping');
            return;
          }
          locked = 'h';
          shell.classList.add('is-swiping');
        }
        if (e.cancelable) e.preventDefault();
        const offset = Math.max(-150, Math.min(0, baseOffset + dx));
        lastOffset = offset;
        row.style.transform = `translate3d(${offset}px, 0, 0)`;
      }, { passive: false });

      const finishSwipe = (cancelled = false) => {
        if (!active && locked !== 'h') return;
        shell.classList.remove('is-swiping');
        const wasHorizontal = locked === 'h';
        active = false;
        locked = '';
        if (!wasHorizontal) return;
        row.dataset.swipeBlockUntil = String(Date.now() + 260);
        if (cancelled) {
          shell.classList.remove('is-open');
          row.style.transform = 'translate3d(0, 0, 0)';
          return;
        }
        if (lastOffset <= -115) {
          shell.classList.add('is-open');
          row.style.transform = 'translate3d(-100%, 0, 0)';
          if (row.dataset.deleting !== '1') {
            row.dataset.deleting = '1';
            setTimeout(() => {
              if (this.isConnected) void this._deleteItemById(itemId);
            }, 130);
          }
        } else if (lastOffset <= -52) {
          shell.classList.add('is-open');
          row.style.transform = 'translate3d(-86px, 0, 0)';
        } else {
          shell.classList.remove('is-open');
          row.style.transform = 'translate3d(0, 0, 0)';
        }
      };

      row.addEventListener('touchend', () => finishSwipe(false), { passive: true });
      row.addEventListener('touchcancel', () => finishSwipe(true), { passive: true });
    });

    slot.querySelectorAll('[data-open-edit]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const row = el.closest('.shop-item-row');
        const shell = el.closest('.shop-swipe-shell');
        if (row && Number(row.dataset.swipeBlockUntil || 0) > Date.now()) {
          return;
        }
        if (shell && shell.classList.contains('is-open')) {
          closeOpenSwipes();
          return;
        }
        closeOpenSwipes();
        this._openEditModal(el.getAttribute('data-open-edit'));
      });
    });
  }

  // Render the collapsible In-Cart tray with Complete Trip to History prompt, Save Basket, Uncheck All, and Clear Checked
  _renderCartTray() {
    const slot = this.shadowRoot && this.shadowRoot.getElementById('cartTraySlot');
    if (!slot) return;
    const metrics = this._getFilteredMetrics();
    const checked = metrics.checked;
    const tripHistory = (this._data && Array.isArray(this._data.trip_history)) ? this._data.trip_history : [];
    const tripCount = tripHistory.length;
    const allCheckedCount = (this._data && Array.isArray(this._data.items))
      ? this._data.items.filter((i) => i.checked).length
      : 0;

    if (!checked.length) {
      this._tripCompletePrompt = null;
      if (tripCount > 0) {
        slot.innerHTML = `
          <div class="sh-shop-panel">
            <div class="cart-history-bar" style="border-top:none;padding-top:0;">
              <div class="panel-head-left">
                <span class="panel-head-title">🛒 In Cart (0)</span>
                ${allCheckedCount > 0 && metrics.filter !== 'all' ? `<span style="font-size:11.5px;color:#94a3b8;">${allCheckedCount} in other stores</span>` : ''}
              </div>
              <button type="button" class="cart-history-link" id="btnCartFooterHistory">🧾 View Trip History (${tripCount}) →</button>
            </div>
          </div>
        `;
        slot.querySelector('#btnCartFooterHistory')?.addEventListener('click', () => this._openBasketsModal('history'));
      } else {
        slot.innerHTML = '';
      }
      return;
    }

    const aisleMap = this._getAisleMap();
    const storeMap = this._getStoreMap();
    const storeLabel = this._getActiveFilterLabel(metrics.filter);

    const resolveDefaultTripTitle = () => {
      if (metrics.filter !== 'all' && metrics.filter !== 'any' && storeMap[metrics.filter]) {
        return `${storeMap[metrics.filter].short || storeMap[metrics.filter].name} Trip`;
      }
      const seenStores = new Set();
      let allTagged = checked.length > 0;
      for (const it of checked) {
        const sts = Array.isArray(it.stores) ? it.stores : [];
        if (!sts.length) { allTagged = false; break; }
        sts.forEach((s) => seenStores.add(s));
      }
      if (allTagged && seenStores.size === 1) {
        const onlySid = Array.from(seenStores)[0];
        const sm = storeMap[onlySid];
        return `${sm ? (sm.short || sm.name) : onlySid} Trip`;
      }
      return 'Shopping Trip';
    };

    const prompt = this._tripCompletePrompt;

    slot.innerHTML = `
      <div class="sh-shop-panel ${this._cartCollapsed ? 'collapsed' : ''}">
        <div class="panel-toggle-head" id="cartTrayToggle">
          <div class="panel-head-left">
            <span class="panel-head-title">🛒 In Cart (${checked.length})</span>
            <span class="panel-subtotal" style="color:#a7f3d0;">${this._fmtMoney(metrics.cartTotal)}</span>
          </div>
          <div class="panel-head-right">
            ${tripCount > 0 ? `<button type="button" class="cart-history-link" id="btnCartHeaderHistory">🧾 History (${tripCount})</button>` : ''}
            <span class="chev-icon">▼</span>
          </div>
        </div>

        <div class="cart-actions-bar">
          <button type="button" class="shop-btn sm success" id="btnCompleteTrip">✅ Complete Trip</button>
          <button type="button" class="shop-btn sm" id="btnCartSaveBasket">💾 Save Basket</button>
          <button type="button" class="shop-btn sm" id="btnUncheckAll">↩️ Uncheck All</button>
          <button type="button" class="shop-btn sm danger" id="btnClearChecked">🧹 Clear</button>
        </div>

        ${prompt ? `
          <div class="cart-complete-prompt">
            <div style="font-size:12px;font-weight:800;color:#a7f3d0;">✅ Save Completed Trip to History</div>
            <div class="cart-complete-row">
              <input type="text" class="cart-trip-input" id="cartTripTitleInput" value="${this._esc(prompt.title)}" placeholder="Trip title (e.g. Walmart Trip)" autocomplete="off">
              <button type="button" class="shop-btn sm success" id="btnConfirmCompleteTrip" ${prompt.busy ? 'disabled' : ''}>
                ${prompt.busy ? '⏳ Saving...' : `Confirm & Save Trip (${this._fmtMoney(metrics.cartTotal)})`}
              </button>
              <button type="button" class="shop-btn sm" id="btnCancelCompleteTrip" ${prompt.busy ? 'disabled' : ''}>Cancel</button>
            </div>
          </div>
        ` : ''}

        ${this._cartCollapsed ? '' : `
          <div class="aisle-items">
            ${checked.map((it) => {
              const meta = aisleMap[it.aisle] || { emoji: '🛒' };
              const pInfo = this._resolveItemPrice(it, metrics.filter);
              const cQty = this._displayQtyNum(it);
              return `
                <div class="shop-item-row is-checked">
                  <button type="button" class="shop-check-hit checked" data-uncheck-id="${this._esc(it.id)}" title="Undo / Move back to list">
                    <span class="shop-check-circle">✓</span>
                  </button>
                  <div class="shop-thumb-wrap">
                    <span class="shop-thumb-emoji">${meta.emoji}</span>
                  </div>
                  <div class="shop-item-mid" data-open-edit="${this._esc(it.id)}">
                    <div class="shop-item-top">
                      <span class="shop-item-name">${this._esc(it.name)}</span>
                      ${cQty > 1 ? `<span class="shop-qty-pill">${cQty}</span>` : ''}
                    </div>
                  </div>
                  <div class="shop-item-right">
                    ${pInfo ? `<span class="price-badge ${pInfo.source === 'exact' ? 'exact' : 'est'}">$${pInfo.price.toFixed(2)}</span>` : ''}
                    <button type="button" class="edit-dots-btn" data-del-checked="${this._esc(it.id)}" title="Delete item">✕</button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        `}

        ${tripCount > 0 ? `
          <div class="cart-history-bar">
            <span style="font-size:11.5px;color:#94a3b8;font-weight:700;">Past receipts &amp; re-addable trips</span>
            <button type="button" class="cart-history-link" id="btnCartFooterHistory">🧾 View Trip History (${tripCount}) →</button>
          </div>
        ` : ''}
      </div>
    `;

    const tog = slot.querySelector('#cartTrayToggle');
    if (tog) {
      tog.addEventListener('click', (e) => {
        if (e.target.closest('#btnCartHeaderHistory')) return;
        this._cartCollapsed = !this._cartCollapsed;
        try { window.sessionStorage.setItem('hub_shop_cart_open', this._cartCollapsed ? '0' : '1'); } catch (_) {}
        this._renderCartTray();
      });
    }

    slot.querySelector('#btnCartHeaderHistory')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this._openBasketsModal('history');
    });
    slot.querySelector('#btnCartFooterHistory')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this._openBasketsModal('history');
    });

    const completeBtn = slot.querySelector('#btnCompleteTrip');
    if (completeBtn) {
      completeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this._tripCompletePrompt) {
          this._tripCompletePrompt = null;
          this._renderCartTray();
          return;
        }
        this._tripCompletePrompt = { title: resolveDefaultTripTitle(), busy: false };
        this._renderCartTray();
        const inp = slot.querySelector('#cartTripTitleInput');
        if (inp) {
          inp.focus();
          try { inp.select(); } catch (_) {}
        }
      });
    }

    const tripInput = slot.querySelector('#cartTripTitleInput');
    const confirmCompleteTrip = async () => {
      if (!this._tripCompletePrompt || this._tripCompletePrompt.busy) return;
      const title = ((tripInput ? tripInput.value : this._tripCompletePrompt.title) || '').trim() || resolveDefaultTripTitle();
      this._tripCompletePrompt.title = title;
      this._tripCompletePrompt.busy = true;
      this._renderCartTray();
      try {
        await this._apiCmd('complete_trip', {
          title,
          completed_by: this._currentUserName(),
          ids: checked.map((i) => i.id).join(','),
          clear_checked: '1',
        }, true);
        this._tripCompletePrompt = null;
        this._renderContent();
        this._toast(`✅ Saved "${title}" to Trip History!`, 'success');
      } catch (err) {
        if (this._tripCompletePrompt) {
          this._tripCompletePrompt.busy = false;
          this._renderCartTray();
        }
        this._toast(`⚠️ ${err.message}`, 'error');
      }
    };
    if (tripInput) {
      tripInput.addEventListener('input', () => {
        if (this._tripCompletePrompt) this._tripCompletePrompt.title = tripInput.value;
      });
      tripInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void confirmCompleteTrip();
        } else if (e.key === 'Escape') {
          this._tripCompletePrompt = null;
          this._renderCartTray();
        }
      });
    }
    slot.querySelector('#btnConfirmCompleteTrip')?.addEventListener('click', confirmCompleteTrip);
    slot.querySelector('#btnCancelCompleteTrip')?.addEventListener('click', () => {
      this._tripCompletePrompt = null;
      this._renderCartTray();
    });

    slot.querySelector('#btnCartSaveBasket')?.addEventListener('click', () => {
      const defStore = (metrics.filter && metrics.filter !== 'all' && metrics.filter !== 'any') ? metrics.filter : '';
      this._openBasketsModal('baskets', {
        saveOpen: true,
        source: 'checked',
        defaultName: storeLabel && storeLabel !== 'Any Store' ? `${storeLabel} Starter Basket` : '',
        store: defStore,
      });
    });

    const uncheckBtn = slot.querySelector('#btnUncheckAll');
    if (uncheckBtn) {
      uncheckBtn.addEventListener('click', async () => {
        const ids = checked.map((i) => i.id).filter(Boolean);
        if (!ids.length) return;
        uncheckBtn.disabled = true;
        try {
          const res = await this._apiCmd('check_all', { checked: '0', ids: ids.join(',') });
          const n = (res && res.action_result && res.action_result.updated_count != null)
            ? Number(res.action_result.updated_count)
            : ids.length;
          this._toast(`↩️ Moved ${n} item${n === 1 ? '' : 's'} back to list`, 'info');
        } catch (err) {
          uncheckBtn.disabled = false;
          this._toast(`⚠️ ${err.message}`, 'error');
        }
      });
    }

    const clr = slot.querySelector('#btnClearChecked');
    if (clr) {
      clr.addEventListener('click', async (e) => {
        e.stopPropagation();
        clr.disabled = true;
        try {
          await this._apiCmd('clear_checked');
          this._toast('🧹 Cleared checked items', 'success');
        } catch (err) {
          clr.disabled = false;
          this._toast(`⚠️ ${err.message}`, 'error');
        }
      });
    }

    slot.querySelectorAll('[data-uncheck-id]').forEach((b) => {
      b.addEventListener('click', () => this._toggleItemChecked(b.getAttribute('data-uncheck-id')));
    });
    slot.querySelectorAll('[data-open-edit]').forEach((b) => {
      b.addEventListener('click', () => this._openEditModal(b.getAttribute('data-open-edit')));
    });
    slot.querySelectorAll('[data-del-checked]').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        void this._deleteItemById(b.getAttribute('data-del-checked'));
      });
    });
  }

  // ============================================================================
  // WEEKLY STAPLES SHELF & STORE TRIP BREAKDOWN
  // ============================================================================

  // Collect canonical dietary claims for a staple by merging explicit tags with regex inference (excluding negated "non-organic" phrases)
  _getStapleClaims(st) {
    const out = [];
    const seen = new Set();
    const pushClaim = (raw) => {
      const s = String(raw || '').trim();
      if (!s) return;
      const canon = CANONICAL_CLAIM_LOOKUP.get(s.toLowerCase()) || s;
      const k = canon.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        out.push(canon);
      }
    };
    if (st && Array.isArray(st.nutrient_claims)) {
      for (const c of st.nutrient_claims) pushClaim(c);
    }
    const text = [st && st.name, st && st.department]
      .filter(Boolean)
      .join(' ')
      .replace(/\b(?:non[-\s]*organic|not\s+organic)\b/gi, ' ');
    if (text) {
      for (const [canon, re] of STAPLE_CLAIM_RULES) {
        if (re.test(text)) pushClaim(canon);
      }
    }
    return out;
  }

  _formatStapleChipText(st) {
    const fullName = String((st && st.name) || '').trim();
    let displayName = fullName;
    let truncated = false;
    if (fullName.length > 44) {
      let cut = fullName.slice(0, 42);
      const sp = cut.lastIndexOf(' ');
      if (sp >= 22) cut = cut.slice(0, sp);
      let end = cut.length;
      while (end > 0 && (cut[end - 1] === ',' || cut[end - 1] === ';' || cut[end - 1] === '-' || cut[end - 1].trim() === '')) {
        end -= 1;
      }
      displayName = `${cut.slice(0, end)}…`;
      truncated = true;
    }
    const brand = String((st && st.brand) || '').trim();
    const showBrand = Boolean(
      brand &&
      !truncated &&
      brand.length <= 15 &&
      fullName.length <= 30 &&
      !fullName.toLowerCase().includes(brand.toLowerCase())
    );
    return { fullName, displayName, brand, showBrand };
  }

  _getStaplesStoreContext() {
    const settings = this._getSettings();
    const storeMap = this._getStoreMap();
    const selStore = (
      settings.store_mode &&
      this._selectedStore &&
      this._selectedStore !== 'all' &&
      this._selectedStore !== 'any' &&
      storeMap[this._selectedStore]
    ) ? this._selectedStore : '';
    const selStoreObj = selStore ? storeMap[selStore] : null;
    const selStoreLabel = selStoreObj ? (selStoreObj.short || selStoreObj.name) : '';
    return { selStore, selStoreLabel };
  }

  // Render the Weekly Staples shell once to preserve search focus across updates, then delegate filtered chip rendering
  _renderStaplesShelf() {
    const slot = this.shadowRoot && this.shadowRoot.getElementById('staplesSlot');
    if (!slot) return;
    const staples = (this._data && Array.isArray(this._data.staples)) ? this._data.staples : [];
    if (!staples.length) {
      this._staplesTrimMode = false;
      slot.innerHTML = '';
      return;
    }

    if (this._staplesSearch === undefined) this._staplesSearch = '';
    if (!this._staplesAisle) this._staplesAisle = 'all';
    if (this._staplesClaim === undefined) this._staplesClaim = '';
    if (this._staplesTrimMode === undefined) this._staplesTrimMode = false;
    if (this._staplesExpandedAll === undefined) this._staplesExpandedAll = false;

    const { selStoreLabel } = this._getStaplesStoreContext();

    if (!slot.querySelector('#staplesPanel')) {
      slot.innerHTML = `
        <div class="sh-shop-panel ${this._staplesCollapsed ? 'collapsed' : ''}" id="staplesPanel">
          <div class="panel-toggle-head" id="staplesToggleHead">
            <div class="panel-head-left">
              <span class="panel-head-title">⭐ Weekly Staples</span>
              <span class="panel-count-pill" id="staplesCountPill">${staples.length}</span>
              <span id="staplesStorePillSlot"></span>
            </div>
            <div class="panel-head-right">
              <button type="button" class="staples-trim-btn ${this._staplesTrimMode ? 'active' : ''}" id="staplesTrimBtn">${this._staplesTrimMode ? '✓ Done' : '✏️ Trim'}</button>
              <span class="chev-icon">▼</span>
            </div>
          </div>
          <div class="staples-open-wrap" id="staplesOpenWrap" style="${this._staplesCollapsed ? 'display:none;' : ''}">
            <div id="staplesTrimHintSlot"></div>
            <div class="staples-controls">
              <div id="staplesSearchSlot"></div>
              <div id="staplesClaimsSlot"></div>
              <div id="staplesAislesSlot"></div>
            </div>
            <div id="staplesBodySlot"></div>
            <div id="staplesFooterSlot"></div>
          </div>
        </div>
      `;

      const hdr = slot.querySelector('#staplesToggleHead');
      if (hdr) {
        hdr.addEventListener('click', () => {
          this._staplesCollapsed = !this._staplesCollapsed;
          try { window.sessionStorage.setItem('hub_shop_staples_col', this._staplesCollapsed ? '1' : '0'); } catch (_) {}
          this._renderStaplesShelf();
        });
      }
      const trimBtn = slot.querySelector('#staplesTrimBtn');
      if (trimBtn) {
        trimBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this._staplesTrimMode = !this._staplesTrimMode;
          if (this._staplesTrimMode && this._staplesCollapsed) {
            this._staplesCollapsed = false;
            try { window.sessionStorage.setItem('hub_shop_staples_col', '0'); } catch (_) {}
          }
          this._renderStaplesShelf();
        });
      }
    }

    const panel = slot.querySelector('#staplesPanel');
    if (panel) panel.classList.toggle('collapsed', Boolean(this._staplesCollapsed));

    const storePillSlot = slot.querySelector('#staplesStorePillSlot');
    if (storePillSlot) {
      storePillSlot.innerHTML = selStoreLabel
        ? `<span class="panel-count-pill staples-store-pill">→ ${this._esc(selStoreLabel)}</span>`
        : '';
    }

    const trimBtn = slot.querySelector('#staplesTrimBtn');
    if (trimBtn) {
      trimBtn.classList.toggle('active', Boolean(this._staplesTrimMode));
      trimBtn.textContent = this._staplesTrimMode ? '✓ Done' : '✏️ Trim';
      trimBtn.title = this._staplesTrimMode
        ? 'Done trimming Weekly Staples'
        : 'Remove staples from Weekly Staples';
    }

    const openWrap = slot.querySelector('#staplesOpenWrap');
    if (openWrap) {
      openWrap.style.display = this._staplesCollapsed ? 'none' : '';
    }

    if (this._staplesCollapsed) {
      this._updateStaplesCollapsedCount(staples);
      return;
    }

    const trimHintSlot = slot.querySelector('#staplesTrimHintSlot');
    if (trimHintSlot) {
      trimHintSlot.innerHTML = this._staplesTrimMode
        ? '<div class="staples-trim-hint">Tap a chip (✕) to un-star from Weekly Staples · Tap 🗑️ to delete permanently from history</div>'
        : '';
    }

    const searchSlot = slot.querySelector('#staplesSearchSlot');
    const showSearch = staples.length >= 6 || Boolean(this._staplesSearch);
    if (searchSlot) {
      if (!showSearch) {
        searchSlot.innerHTML = '';
      } else {
        const existingInput = searchSlot.querySelector('#staplesSearchInput');
        if (!existingInput) {
          searchSlot.innerHTML = `
            <div class="dietary-search-wrap">
              <span style="font-size:13px;opacity:.8;">🔍</span>
              <input type="search" class="dietary-search-input" id="staplesSearchInput" value="${this._esc(this._staplesSearch)}" placeholder="Search staples by name, brand, dept, or claim..." autocomplete="off">
              <button type="button" class="dietary-clear-btn" id="staplesSearchClear" title="Clear staples search" style="${this._staplesSearch ? '' : 'display:none;'}">✕</button>
            </div>
          `;
          const searchIn = searchSlot.querySelector('#staplesSearchInput');
          const clearBtn = searchSlot.querySelector('#staplesSearchClear');
          if (searchIn) {
            searchIn.addEventListener('input', () => {
              this._staplesSearch = searchIn.value;
              if (clearBtn) clearBtn.style.display = this._staplesSearch ? '' : 'none';
              this._renderStaplesFilteredBody();
            });
            searchIn.addEventListener('keydown', (e) => {
              if (e.key === 'Escape' && this._staplesSearch) {
                this._staplesSearch = '';
                searchIn.value = '';
                if (clearBtn) clearBtn.style.display = 'none';
                this._renderStaplesFilteredBody();
              }
            });
          }
          if (clearBtn) {
            clearBtn.addEventListener('click', () => {
              this._staplesSearch = '';
              if (searchIn) {
                searchIn.value = '';
                searchIn.focus();
              }
              clearBtn.style.display = 'none';
              this._renderStaplesFilteredBody();
            });
          }
        } else {
          const isFocused = this.shadowRoot && this.shadowRoot.activeElement === existingInput;
          if (!isFocused && existingInput.value !== this._staplesSearch) {
            existingInput.value = this._staplesSearch;
          }
          const clearBtn = searchSlot.querySelector('#staplesSearchClear');
          if (clearBtn) clearBtn.style.display = this._staplesSearch ? '' : 'none';
        }
      }
    }

    this._renderStaplesFilteredBody();
  }

  // Filter staples by claim, multi-token search, and aisle while computing facet counts for dropdown selectors
  _filterStaplesEntries(staples) {
    const aisles = this._getAisles();
    const aisleMap = this._getAisleMap();
    const entries = staples.map((st, idx) => {
      const claims = this._getStapleClaims(st);
      const rawAisle = String((st && st.aisle) || '').trim();
      const aisleId = (rawAisle && aisleMap[rawAisle]) ? rawAisle : 'other';
      const meta = aisleMap[aisleId] || { id: aisleId, name: aisleId, emoji: '🛒' };
      return { st, idx, claims, aisleId, aisleName: meta.name };
    });

    const claimCounts = new Map();
    const presentAisles = new Set();
    for (const entry of entries) {
      presentAisles.add(entry.aisleId);
      for (const c of entry.claims) {
        claimCounts.set(c, (claimCounts.get(c) || 0) + 1);
      }
    }

    if (this._staplesClaim && !claimCounts.has(this._staplesClaim)) {
      this._staplesClaim = '';
    }
    if (this._staplesAisle !== 'all' && !presentAisles.has(this._staplesAisle)) {
      this._staplesAisle = 'all';
    }

    const qTokens = String(this._staplesSearch || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const targetClaimLower = String(this._staplesClaim || '').trim().toLowerCase();

    const claimAndSearchFiltered = entries.filter((entry) => {
      const { st, claims, aisleName } = entry;
      if (targetClaimLower && !claims.some((c) => c.toLowerCase() === targetClaimLower)) {
        return false;
      }
      if (qTokens.length) {
        const hay = [
          st.name,
          st.brand,
          st.department,
          Array.isArray(st.department_path) ? st.department_path.join(' ') : '',
          claims.join(' '),
          aisleName,
          st.ingredients,
          Array.isArray(st.allergens) ? st.allergens.join(' ') : '',
        ].filter(Boolean).join(' ').toLowerCase();
        if (!qTokens.every((tok) => hay.includes(tok))) return false;
      }
      return true;
    });

    const aisleCounts = new Map();
    for (const entry of claimAndSearchFiltered) {
      aisleCounts.set(entry.aisleId, (aisleCounts.get(entry.aisleId) || 0) + 1);
    }

    const filtered = this._staplesAisle === 'all'
      ? claimAndSearchFiltered
      : claimAndSearchFiltered.filter((e) => e.aisleId === this._staplesAisle);

    return { aisles, aisleMap, claimCounts, claimAndSearchFiltered, aisleCounts, filtered };
  }

  _updateStaplesCollapsedCount(staples) {
    const countPill = this.shadowRoot && this.shadowRoot.getElementById('staplesCountPill');
    if (!countPill) return;
    const { filtered } = this._filterStaplesEntries(staples);
    countPill.textContent = filtered.length !== staples.length
      ? `${filtered.length}/${staples.length}`
      : `${staples.length}`;
  }

  // Render filtered aisle/claim dropdowns, aisle-grouped staple chips, Trim/Purge controls, and scroll-box expansion toggle
  _renderStaplesFilteredBody() {
    const slot = this.shadowRoot && this.shadowRoot.getElementById('staplesSlot');
    if (!slot) return;
    const staples = (this._data && Array.isArray(this._data.staples)) ? this._data.staples : [];
    const {
      aisles,
      aisleMap,
      claimCounts,
      claimAndSearchFiltered,
      aisleCounts,
      filtered,
    } = this._filterStaplesEntries(staples);

    const countPill = slot.querySelector('#staplesCountPill');
    if (countPill) {
      countPill.textContent = filtered.length !== staples.length
        ? `${filtered.length}/${staples.length}`
        : `${staples.length}`;
    }

    const claimsSlot = slot.querySelector('#staplesClaimsSlot');
    const aislesSlot = slot.querySelector('#staplesAislesSlot');
    if (claimsSlot) {
      const hasClaims = claimCounts.size > 0;
      const sortedClaims = hasClaims
        ? Array.from(claimCounts.entries()).sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
        : [];
      const hasActiveFilter = Boolean(this._staplesAisle !== 'all' || this._staplesClaim);
      const rowCls = `staples-select-row${hasClaims ? '' : ' single'}${hasActiveFilter ? ' has-reset' : ''}`;
      claimsSlot.innerHTML = `
        <div class="${rowCls}">
          <select class="staples-select ${this._staplesAisle !== 'all' ? 'active' : ''}" id="staplesAisleSelect" aria-label="Filter staples by category">
            <option value="all" ${this._staplesAisle === 'all' ? 'selected' : ''}>🗂️ All Categories (${claimAndSearchFiltered.length})</option>
            ${aisles.map((a) => {
              const cnt = aisleCounts.get(a.id) || 0;
              if (cnt < 1) return '';
              return `<option value="${this._esc(a.id)}" ${this._staplesAisle === a.id ? 'selected' : ''}>${a.emoji} ${this._esc(a.name)} (${cnt})</option>`;
            }).join('')}
          </select>
          ${hasClaims ? `
            <select class="staples-select ${this._staplesClaim ? 'active' : ''}" id="staplesClaimSelect" aria-label="Filter staples by dietary claim">
              <option value="" ${!this._staplesClaim ? 'selected' : ''}>🧬 All Claims (${sortedClaims.length})</option>
              ${sortedClaims.map(([claim, cnt]) => {
                const style = this._claimBadgeStyle(claim);
                return `<option value="${this._esc(claim)}" ${this._staplesClaim === claim ? 'selected' : ''}>${style.emoji} ${this._esc(claim)} (${cnt})</option>`;
              }).join('')}
            </select>
          ` : ''}
          ${hasActiveFilter ? `<button type="button" class="staples-reset-pill" id="staplesFilterResetBtn" title="Reset category &amp; claim filters">✕</button>` : ''}
        </div>
      `;
      const aisleSel = claimsSlot.querySelector('#staplesAisleSelect');
      if (aisleSel) {
        aisleSel.addEventListener('change', () => {
          this._staplesAisle = aisleSel.value || 'all';
          this._renderStaplesFilteredBody();
        });
      }
      const claimSel = claimsSlot.querySelector('#staplesClaimSelect');
      if (claimSel) {
        claimSel.addEventListener('change', () => {
          this._staplesClaim = claimSel.value || '';
          this._renderStaplesFilteredBody();
        });
      }
      const resetBtn = claimsSlot.querySelector('#staplesFilterResetBtn');
      if (resetBtn) {
        resetBtn.addEventListener('click', () => {
          this._staplesAisle = 'all';
          this._staplesClaim = '';
          this._renderStaplesFilteredBody();
        });
      }
    }
    if (aislesSlot) {
      aislesSlot.innerHTML = '';
    }

    const bodySlot = slot.querySelector('#staplesBodySlot');
    const footerSlot = slot.querySelector('#staplesFooterSlot');
    if (!bodySlot) return;

    const prevBodyScroll = bodySlot.scrollTop || 0;
    const useScrollBox = this._staplesAisle === 'all' && filtered.length > 16;
    bodySlot.className = `staples-body${useScrollBox ? ` staples-scroll-box${this._staplesExpandedAll ? ' expanded' : ''}` : ''}`;

    if (!filtered.length) {
      bodySlot.innerHTML = `
        <div class="staples-empty">
          <div>No staples match the current filters.</div>
          <button type="button" class="shop-btn sm" id="staplesResetFiltersBtn">Reset Filters</button>
        </div>
      `;
      if (footerSlot) footerSlot.innerHTML = '';
      const resetBtn = bodySlot.querySelector('#staplesResetFiltersBtn');
      if (resetBtn) {
        resetBtn.addEventListener('click', () => {
          this._staplesSearch = '';
          this._staplesClaim = '';
          this._staplesAisle = 'all';
          const searchIn = slot.querySelector('#staplesSearchInput');
          const clearBtn = slot.querySelector('#staplesSearchClear');
          if (searchIn) searchIn.value = '';
          if (clearBtn) clearBtn.style.display = 'none';
          this._renderStaplesFilteredBody();
        });
      }
      return;
    }

    const { selStore, selStoreLabel } = this._getStaplesStoreContext();
    const activeByName = new Map();
    ((this._data && this._data.items) || []).forEach((i) => {
      if (!i.checked) activeByName.set(String(i.name || '').trim().toLowerCase(), i);
    });

    const grouped = new Map();
    for (const a of aisles) grouped.set(a.id, []);
    for (const entry of filtered) {
      if (!grouped.has(entry.aisleId)) grouped.set(entry.aisleId, []);
      grouped.get(entry.aisleId).push(entry);
    }

    const sectionsHtml = [];
    for (const [aid, list] of grouped.entries()) {
      if (!list.length) continue;
      list.sort((a, b) => {
        const cntDiff = (Number(b.st.count) || 0) - (Number(a.st.count) || 0);
        if (cntDiff !== 0) return cntDiff;
        return String(a.st.name || '').localeCompare(String(b.st.name || ''));
      });
      const meta = aisleMap[aid] || { id: aid, name: aid.replace(/_/g, ' '), emoji: '🛒' };
      sectionsHtml.push(`
        <div class="staples-cat-group">
          <div class="staples-cat-head">${meta.emoji} ${this._esc(meta.name)} · ${list.length}</div>
          <div class="staples-wrap">
            ${list.map(({ st, idx, claims }) => {
              const { fullName, displayName, brand, showBrand } = this._formatStapleChipText(st);
              const existing = activeByName.get(fullName.toLowerCase());
              const onList = Boolean(
                existing && (!selStore || (Array.isArray(existing.stores) && existing.stores.includes(selStore)))
              );
              const pInfo = this._resolveItemPrice(st, selStore || 'all', false);
              const claimEmojis = [];
              const seenEmojis = new Set();
              for (const c of claims) {
                const em = this._claimBadgeStyle(c).emoji;
                if (em && !seenEmojis.has(em)) {
                  seenEmojis.add(em);
                  claimEmojis.push(em);
                  if (claimEmojis.length >= 2) break;
                }
              }
              const tipParts = [fullName];
              if (brand && !fullName.toLowerCase().includes(brand.toLowerCase())) tipParts.push(brand);
              if (claims.length) tipParts.push(claims.join(', '));
              if (pInfo && pInfo.price > 0) tipParts.push(`$${pInfo.price.toFixed(2)}`);
              const tip = this._staplesTrimMode
                ? `Remove "${fullName}" from Weekly Staples`
                : tipParts.join(' • ');
              const cls = this._staplesTrimMode
                ? 'staple-chip trim-mode'
                : `staple-chip${onList ? ' on-list' : ''}`;
              const stKey = String(st.key || st.name || '').trim();
              return `
                <button type="button" class="${cls}" data-staple-idx="${idx}" title="${this._esc(tip)}">
                  <span class="staple-name">${this._esc(displayName)}</span>
                  ${showBrand ? `<span class="staple-brand">· ${this._esc(brand)}</span>` : ''}
                  ${claimEmojis.length ? `<span class="staple-claim-emojis" title="${this._esc(claims.join(', '))}">${claimEmojis.join('')}</span>` : ''}
                  ${pInfo && pInfo.price > 0 ? `<span class="staple-price">$${pInfo.price.toFixed(2)}</span>` : ''}
                  ${this._staplesTrimMode
                    ? `<span class="staple-trim-x">✕</span><span class="staple-purge-btn" role="button" tabindex="0" data-staple-purge="${this._esc(stKey)}" data-staple-name="${this._esc(fullName)}" title="Delete permanently from list &amp; history">🗑️</span>`
                    : (onList ? '<span class="staple-check">✓</span>' : '')}
                </button>
              `;
            }).join('')}
          </div>
        </div>
      `);
    }

    bodySlot.innerHTML = sectionsHtml.join('');
    bodySlot.scrollTop = prevBodyScroll;

    bodySlot.querySelectorAll('[data-staple-purge]').forEach((el) => {
      const runPurge = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        const key = String(el.getAttribute('data-staple-purge') || '').trim();
        const name = String(el.getAttribute('data-staple-name') || key).trim();
        if (!key) return;
        const parentBtn = el.closest('[data-staple-idx]');
        if (parentBtn) parentBtn.disabled = true;
        try {
          await this._purgeHistoryEntry(key, name, false);
        } finally {
          if (parentBtn && parentBtn.isConnected) parentBtn.disabled = false;
        }
      };
      el.addEventListener('click', runPurge);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') void runPurge(e);
      });
    });

    const entryByIdx = new Map(filtered.map((e) => [e.idx, e]));
    bodySlot.querySelectorAll('[data-staple-idx]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        if (e && e.target && e.target.closest && e.target.closest('[data-staple-purge]')) return;
        const idx = Number(btn.getAttribute('data-staple-idx'));
        const entry = entryByIdx.get(idx);
        if (!entry) return;
        await this._handleStapleChipClick(btn, entry.st, entry.claims, activeByName, selStore, selStoreLabel);
      });
    });

    if (footerSlot) {
      if (useScrollBox) {
        footerSlot.innerHTML = `
          <div class="staples-footer">
            <button type="button" class="shop-btn sm" id="staplesExpandBtn">
              ${this._staplesExpandedAll ? '⤡ Compact Scroll' : `⤢ Show All (${filtered.length})`}
            </button>
          </div>
        `;
        const expBtn = footerSlot.querySelector('#staplesExpandBtn');
        if (expBtn) {
          expBtn.addEventListener('click', () => {
            this._staplesExpandedAll = !this._staplesExpandedAll;
            this._renderStaplesFilteredBody();
          });
        }
      } else {
        footerSlot.innerHTML = '';
      }
    }
  }

  // Handle staple chip tap: un-star in Trim mode, tag active store onto an existing list item, or add enriched staple metadata
  async _handleStapleChipClick(btn, st, claims, activeByName, selStore, selStoreLabel) {
    if (!st) return;
    if (this._staplesTrimMode) {
      btn.disabled = true;
      try {
        await this._apiCmd('toggle_staple', { key: st.key || st.name });
        this._toast(`Removed ${st.name} from Weekly Staples`, 'info');
      } catch (err) {
        this._toast(`⚠️ ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
      return;
    }

    const key = String(st.name || '').trim().toLowerCase();
    const existing = activeByName.get(key);
    if (existing) {
      const existingStores = Array.isArray(existing.stores) ? existing.stores : [];
      if (!selStore || existingStores.includes(selStore)) {
        this._toast(`${st.name} is already on your ${selStoreLabel ? `${selStoreLabel} ` : ''}list ✓`);
        return;
      }
      btn.disabled = true;
      try {
        const mergedStores = Array.from(new Set([...existingStores, selStore]));
        await this._apiCmd('update', { id: existing.id, stores: mergedStores.join(',') });
        this._toast(`⭐ Added ${st.name} to ${selStoreLabel}`, 'success');
      } catch (err) {
        this._toast(`⚠️ ${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
      return;
    }

    btn.disabled = true;
    try {
      const params = {
        name: st.name,
        qty: String(this._displayQtyNum(st)),
        aisle: st.aisle || '',
        added_by: this._currentUserName(),
      };
      if (selStore) {
        params.stores = selStore;
        const sp = st.store_prices && st.store_prices[selStore];
        if (sp && sp.price != null && Number(sp.price) > 0) {
          params.price = sp.price;
          params.price_source = sp.source || 'est';
        } else if (st.price != null && Number(st.price) > 0) {
          params.price = st.price;
          params.price_source = st.price_source || 'est';
        }
      } else {
        if (Array.isArray(st.stores) && st.stores.length) params.stores = st.stores.join(',');
        if (st.price != null && Number(st.price) > 0) {
          params.price = st.price;
          params.price_source = st.price_source || 'est';
        }
      }
      if (st.brand) params.brand = st.brand;
      if (st.image_url) params.image_url = st.image_url;
      if (st.upc) params.upc = st.upc;
      if (st.us_item_id || st.usItemId) params.us_item_id = String(st.us_item_id || st.usItemId);
      if (st.department) params.department = st.department;
      if (Array.isArray(st.department_path) && st.department_path.length) {
        params.department_path = JSON.stringify(st.department_path);
      }
      if (Array.isArray(claims) && claims.length) params.nutrient_claims = claims.join(', ');
      if (st.ingredients) params.ingredients = st.ingredients;
      if (Array.isArray(st.allergens) && st.allergens.length) {
        params.allergens = st.allergens.join(', ');
      }
      await this._apiCmd('add', params);
      this._toast(`⭐ Added ${st.name}${selStoreLabel ? ` (${selStoreLabel})` : ''}`, 'success');
    } catch (err) {
      this._toast(`⚠️ ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  // Render sidebar per-store item count and estimated spend summary (clicking a row toggles that store filter)
  _renderStoreBreakdown() {
    const slot = this.shadowRoot && this.shadowRoot.getElementById('storeBreakdownSlot');
    if (!slot) return;
    const settings = this._getSettings();
    if (!settings.store_mode) {
      slot.innerHTML = '';
      return;
    }
    const items = (this._data && Array.isArray(this._data.items)) ? this._data.items.filter((i) => !i.checked) : [];

    slot.innerHTML = `
      <div class="sh-shop-panel">
        <div class="panel-head-left">
          <span class="panel-head-title">🏬 Store Trip Summary</span>
        </div>
        <div class="store-sum-list">
          ${settings.stores.map((st) => {
            const matched = items.filter((i) => Array.isArray(i.stores) && i.stores.includes(st.id));
            let tot = 0;
            for (const it of matched) {
              const p = this._resolveItemPrice(it, st.id);
              if (p) tot += p.price;
            }
            const stat = { count: matched.length, total: Math.round(tot * 100) / 100 };
            const isAct = this._selectedStore === st.id;
            return `
              <button type="button" class="store-sum-row ${isAct ? 'active' : ''}" data-sum-store="${this._esc(st.id)}">
                <span class="store-sum-left">
                  <span class="store-dot" style="background:${this._esc(st.color || '#38bdf8')};"></span>
                  <span>${this._esc(st.short || st.name)}</span>
                </span>
                <span style="font-variant-numeric:tabular-nums;color:#cbd5e1;">
                  ${stat.count || 0} · ${this._fmtMoney(stat.total || 0)}
                </span>
              </button>
            `;
          }).join('')}
        </div>
      </div>
    `;
    slot.querySelectorAll('[data-sum-store]').forEach((b) => {
      b.addEventListener('click', () => {
        const sid = b.getAttribute('data-sum-store');
        this._setSelectedStore(this._selectedStore === sid ? 'all' : sid);
      });
    });
  }


  // ============================================================================
  // MODULAR SUBMODULE DELEGATION & UNIVERSAL AI SCANNER BRIDGE
  // ============================================================================

  // Ensure lazy shopping/ modal submodules are loaded and mixed onto the prototype
  _ensureShoppingModules() {
    return _loadShoppingSubmodules();
  }

  // Hand off camera/photo/barcode/receipt uploads to shared window.HubShoppingScan (Gemini + UPC lookup modal)
  async _handleScanFile(file) {
    if (!window.HubShoppingScan) {
      this._toast('Scanner module unavailable', 'error');
      return;
    }
    const settings = this._getSettings();
    const defaultStore = (this._selectedStore && this._selectedStore !== 'all' && this._selectedStore !== 'any' && this._quickAddUseFilterStore)
      ? this._selectedStore
      : '';
    await window.HubShoppingScan.scanFile(this._hass, file, {
      userName: this._currentUserName(),
      aisles: this._getAisles(),
      stores: settings.stores,
      defaultStore,
      onRetake: () => this.shadowRoot && this.shadowRoot.getElementById('scanFileInput')?.click(),
      onBulkAdd: (chosen) => this._bulkAddItems(chosen, this._currentUserName()),
      onUpdated: (updated) => {
        if (updated && Array.isArray(updated.items)) {
          this._data = updated;
          this._renderContent();
          this._scheduleAutoPriceRefresh();
        } else {
          void this._fetchStatus(true);
        }
      },
    });
  }

  // Self-replacing lazy proxy stubs: once shopping/ mixins load onto the prototype, each stub forwards the call to the real implementation
  _openEditModal(...args) {
    const proxy = this._openEditModal;
    void this._ensureShoppingModules().then(() => {
      if (this._openEditModal !== proxy) this._openEditModal(...args);
    });
  }

  _openSettingsModal(...args) {
    const proxy = this._openSettingsModal;
    void this._ensureShoppingModules().then(() => {
      if (this._openSettingsModal !== proxy) this._openSettingsModal(...args);
    });
  }

  _openWalmartCartModal(...args) {
    const proxy = this._openWalmartCartModal;
    void this._ensureShoppingModules().then(() => {
      if (this._openWalmartCartModal !== proxy) this._openWalmartCartModal(...args);
    });
  }

  _openBasketsModal(...args) {
    const proxy = this._openBasketsModal;
    void this._ensureShoppingModules().then(() => {
      if (this._openBasketsModal !== proxy) this._openBasketsModal(...args);
    });
  }

  _openCatalogModal(...args) {
    const proxy = this._openCatalogModal;
    void this._ensureShoppingModules().then(() => {
      if (this._openCatalogModal !== proxy) this._openCatalogModal(...args);
    });
  }
}

// ============================================================================
// CARD REGISTRATION, HOT-UPGRADE MIGRATION & SUBMODULE PRELOAD
// ============================================================================
window.HubCore.registerCard(
  'unified-shopping-hub',
  UnifiedShoppingHub,
  SHOPPING_HUB_VER,
  {
    name: 'Unified Shopping Hub',
    description: 'Interactive family shopping list with store prices, product catalog, AI photo scanner, starter baskets, and kids requests.',
  },
  (el, ver) => {
    _applyLoadedShoppingMixins();
    if ((el._shoppingHubVersion || 0) < ver) {
      el._shoppingHubVersion = ver;
      if (el._staplesSearch === undefined) el._staplesSearch = '';
      if (!el._staplesAisle) el._staplesAisle = 'all';
      if (el._staplesClaim === undefined) el._staplesClaim = '';
      if (el._staplesTrimMode === undefined) el._staplesTrimMode = false;
      if (el._staplesExpandedAll === undefined) el._staplesExpandedAll = false;
      if (el._quickAddQty === undefined) el._quickAddQty = 1;
      if (!(el._qtySaveTimers instanceof Map)) el._qtySaveTimers = new Map();
      if (!(el._pendingDeletes instanceof Set)) el._pendingDeletes = new Set();
      if (el._basketsDraft === undefined) el._basketsDraft = null;
      if (el._catDetailDraft === undefined) el._catDetailDraft = null;
      if (el._catalogOpen === undefined) el._catalogOpen = false;
      if (!el._catalogState || typeof el._catalogState !== 'object') {
        el._catalogState = null;
        if (typeof el._ensureCatalogState === 'function') el._ensureCatalogState();
      }
      if (el._tripCompletePrompt === undefined) el._tripCompletePrompt = null;
      if (el._wmSyncInitSent === undefined) el._wmSyncInitSent = false;
      if (el._edPurgeTimer === undefined) el._edPurgeTimer = null;
      if (el._catPurgeTimer === undefined) el._catPurgeTimer = null;
      el._installPtrGuard();
      el._ensureWmMessageListener();
      el._renderShell(true);
      el._ensurePollTimer();
      el._fetchStatus(true);
      el._maybeSendProactiveWmReady();
    }
  }
);
_applyLoadedShoppingMixins();
void _loadShoppingSubmodules().catch(() => {});
